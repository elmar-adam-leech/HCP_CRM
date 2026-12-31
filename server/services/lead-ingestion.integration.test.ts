/**
 * Real-Postgres coverage for the two-field lead identity critical section.
 * These tests deliberately use ingestLead rather than mocking storage: the
 * advisory-lock holder and the normal storage writes use separate pool
 * checkouts, which is the race this suite protects.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { contacts, leads, activities } from '@shared/schema';
import { db } from '../db';
import { storage } from '../storage';
import { ingestLead } from './lead-ingestion';

const RUN = !!process.env.DATABASE_URL;
const d = RUN ? describe : describe.skip;

let contractorId: string;
let otherContractorId: string;
let serial = 0;

function unique(prefix: string): string {
  serial++;
  return `${prefix}-${Date.now()}-${serial}`;
}

function leadInput(overrides: Record<string, unknown> = {}) {
  return {
    name: 'Ada Example',
    emails: ['ada@example.test'],
    phones: ['(415) 555-1212'],
    source: 'test-intake',
    identityPolicy: 'two-field' as const,
    skipAutoAssign: true,
    skipWorkflows: true,
    skipHcpSync: true,
    ...overrides,
  };
}

async function tenantRows(tenantId = contractorId) {
  return db.select({
    contactId: contacts.id,
    emails: contacts.emails,
    phones: contacts.phones,
    notes: contacts.notes,
    leadId: leads.id,
    createdAt: leads.createdAt,
  }).from(contacts)
    .leftJoin(leads, and(eq(leads.contactId, contacts.id), eq(leads.contractorId, tenantId)))
    .where(eq(contacts.contractorId, tenantId));
}

beforeAll(async () => {
  // Runtime applies this idempotent schema-drift migration during boot. The
  // standalone Vitest process intentionally does not boot the app, so make
  // the real-DB test environment match that contract before using ingestion.
  await db.execute(sql`ALTER TABLE contacts ADD COLUMN IF NOT EXISTS submission_creation_key text`);
  await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS contacts_submission_creation_idx
    ON contacts (contractor_id, submission_creation_key)`);
  await db.execute(sql`ALTER TABLE leads ADD COLUMN IF NOT EXISTS submission_creation_keys text[] NOT NULL DEFAULT '{}'`);

  const suffix = unique('lead-identity');
  const [primary] = await db.execute<{ id: string }>(sql`
    INSERT INTO contractors (name, domain)
    VALUES (${`Lead identity ${suffix}`}, ${`${suffix}.example.test`})
    RETURNING id
  `).then(result => result.rows);
  const [other] = await db.execute<{ id: string }>(sql`
    INSERT INTO contractors (name, domain)
    VALUES (${`Lead identity other ${suffix}`}, ${`other-${suffix}.example.test`})
    RETURNING id
  `).then(result => result.rows);
  contractorId = primary.id;
  otherContractorId = other.id;
});

afterEach(async () => {
  if (!contractorId) return;
  await db.execute(sql`DELETE FROM consent_logs WHERE contractor_id IN (${contractorId}, ${otherContractorId})`);
  await db.delete(contacts).where(eq(contacts.contractorId, contractorId));
  await db.delete(contacts).where(eq(contacts.contractorId, otherContractorId));
});

afterAll(async () => {
  if (!contractorId) return;
  await db.execute(sql`DELETE FROM consent_logs WHERE contractor_id IN (${contractorId}, ${otherContractorId})`);
  await db.execute(sql`DELETE FROM contractors WHERE id IN (${contractorId}, ${otherContractorId})`);
});

d('lead ingestion two-field identity (real Postgres)', () => {
  it.each([
    ['email-first', 'Email intake', 'Facebook intake'],
    ['social-first', 'Facebook intake', 'Email intake'],
  ])('keeps one lead and both timeline activities for concurrent %s arrivals', async (_order, firstSource, secondSource) => {
    const name = ` Ada   ${unique('Concurrent')} `;
    const [first, second] = await Promise.all([
      ingestLead(contractorId, leadInput({
        name,
        emails: ['ada.secondary@example.test'],
        phones: ['+1 415 555 1212'],
        source: firstSource,
        activityNote: `received from ${firstSource}`,
        activityExternalId: unique('activity'),
        submissionId: unique('submission'),
      })),
      ingestLead(contractorId, leadInput({
        name: name.trim().replace(/\s+/g, ' '),
        emails: ['ADA.SECONDARY@EXAMPLE.TEST', 'richer@example.test'],
        phones: ['415-555-1212', '(415) 555-0000'],
        source: secondSource,
        activityNote: `received from ${secondSource}`,
        activityExternalId: unique('activity'),
        submissionId: unique('submission'),
      })),
    ]);

    expect([first.isNewContact, second.isNewContact].filter(Boolean)).toHaveLength(1);
    expect([first.skippedDuplicateLead, second.skippedDuplicateLead].filter(Boolean)).toHaveLength(1);
    expect(first.contact.id).toBe(second.contact.id);
    expect(first.lead.id).toBe(second.lead.id);

    // Reload from Postgres to prove the retained card sees the additive
    // contact fields, not an in-memory enrichment snapshot.
    const [saved] = await db.select().from(contacts)
      .where(and(eq(contacts.id, first.contact.id), eq(contacts.contractorId, contractorId)));
    expect(saved.emails).toEqual(expect.arrayContaining(['richer@example.test']));
    expect(saved.phones).toEqual(expect.arrayContaining(['(415) 555-0000']));
    const timeline = await db.select().from(activities).where(and(
      eq(activities.contractorId, contractorId),
      eq(activities.contactId, saved.id),
      eq(activities.leadId, first.lead.id),
    ));
    expect(timeline).toHaveLength(2);
  });

  it('serializes concurrent sparse-identity retries for the same provider submission', async () => {
    const submissionId = unique('sparse-submission');
    const [first, second] = await Promise.all([
      ingestLead(contractorId, leadInput({
        name: 'Unknown Lead',
        emails: [],
        phones: [],
        source: 'sparse-channel',
        submissionId,
      })),
      ingestLead(contractorId, leadInput({
        name: 'Unknown Lead',
        emails: [],
        phones: [],
        source: 'sparse-channel',
        submissionId,
      })),
    ]);

    expect(first.contact.id).toBe(second.contact.id);
    expect(first.lead.id).toBe(second.lead.id);
    expect([first.isNewContact, second.isNewContact].filter(Boolean)).toHaveLength(1);
  });

  it('matches every supported pair using secondary methods, but ignores blank and invalid evidence', async () => {
    const original = await ingestLead(contractorId, leadInput({
      emails: ['primary@example.test', 'secondary@example.test'],
      phones: ['(415) 555-1111', '(415) 555-2222'],
    }));

    for (const values of [
      { name: ' ADA   EXAMPLE ', emails: ['SECONDARY@EXAMPLE.TEST'], phones: [] },
      { name: 'Ada Example', emails: [], phones: ['4155552222'] },
      { name: 'Unknown Lead', emails: ['primary@example.test'], phones: ['+1 (415) 555-1111'] },
    ]) {
      const result = await ingestLead(contractorId, leadInput(values));
      expect(result.contact.id).toBe(original.contact.id);
      expect(result.skippedDuplicateLead).toBe(true);
    }

    const insufficient = await ingestLead(contractorId, leadInput({
      name: 'Unknown Lead',
      emails: ['not an email'],
      phones: ['123'],
    }));
    expect(insufficient.isNewContact).toBe(true);
  });

  it('does not cross tenant boundaries and reports conflicting candidates', async () => {
    await ingestLead(otherContractorId, leadInput());
    const isolated = await ingestLead(contractorId, leadInput());
    expect(isolated.isNewContact).toBe(true);

    // Make a second local record outside the normal ingestion path to simulate
    // historical duplicates. An automatic winner would be data loss.
    await db.insert(contacts).values({
      name: 'Ada Example',
      emails: ['ada@example.test'],
      phones: ['(415) 555-1212'],
      contractorId,
      type: 'lead',
      status: 'new',
    });
    await expect(ingestLead(contractorId, leadInput())).rejects.toMatchObject({
      code: 'LEAD_IDENTITY_AMBIGUOUS',
    });
  });

  it('rejects identity fields split across two stored contacts instead of enriching either one', async () => {
    await db.insert(contacts).values([
      {
        name: 'Ada Example',
        emails: ['ada@example.test'],
        phones: [],
        contractorId,
        type: 'lead',
        status: 'new',
      },
      {
        name: 'Someone Else',
        emails: [],
        phones: ['(415) 555-1212'],
        contractorId,
        type: 'lead',
        status: 'new',
      },
    ]);

    await expect(ingestLead(contractorId, leadInput({
      skipContactMatching: true,
    }))).rejects.toMatchObject({ code: 'LEAD_IDENTITY_AMBIGUOUS' });
    expect(await tenantRows()).toHaveLength(2);
  });

  it('attaches an ambiguous webhook lead, tags it for review, and keeps submission retries idempotent', async () => {
    const [older] = await db.insert(contacts).values({
      name: 'Ada Example',
      emails: ['ada@example.test'],
      phones: ['(415) 555-1212'],
      contractorId,
      type: 'lead',
      status: 'new',
    }).returning();
    const [newer] = await db.insert(contacts).values({
      name: 'Ada Example',
      emails: ['ada@example.test'],
      phones: ['(415) 555-1212'],
      contractorId,
      type: 'lead',
      status: 'new',
    }).returning();
    await db.insert(leads).values({
      contactId: older.id,
      contractorId,
      status: 'new',
      source: 'older-history',
    });
    await db.insert(leads).values({
      contactId: newer.id,
      contractorId,
      status: 'new',
      source: 'newer-history',
    });
    await db.execute(sql`
      UPDATE leads
      SET created_at = NOW() - INTERVAL '3 days'
      WHERE contact_id = ${older.id} AND contractor_id = ${contractorId}
    `);
    await db.execute(sql`
      UPDATE leads
      SET created_at = NOW() - INTERVAL '2 days'
      WHERE contact_id = ${newer.id} AND contractor_id = ${contractorId}
    `);

    const submissionId = unique('ambiguous-webhook');
    const first = await ingestLead(contractorId, leadInput({
      identityAmbiguityPolicy: 'attach',
      submissionId,
      source: 'webhook',
      notes: 'please call',
    }));
    expect(first.identityAmbiguous).toBe(true);
    expect(first.candidateIds).toEqual(expect.arrayContaining([older.id, newer.id]));
    expect(first.contact.id).toBe(newer.id);
    expect(first.skippedDuplicateLead).toBe(false);
    expect(first.contact.tags).toEqual(expect.arrayContaining(['identity-review']));
    expect(first.contact.notes).toContain(older.id);
    expect(first.contact.notes).toContain(newer.id);

    const retry = await ingestLead(contractorId, leadInput({
      identityAmbiguityPolicy: 'attach',
      submissionId,
      source: 'webhook',
      notes: 'please call',
    }));
    expect(retry.lead.id).toBe(first.lead.id);
    expect(retry.skippedDuplicateLead).toBe(true);
    const createdLeads = await db.select({ id: leads.id }).from(leads)
      .where(and(eq(leads.contractorId, contractorId), eq(leads.contactId, newer.id)));
    expect(createdLeads).toHaveLength(2);
    expect(createdLeads.filter(row => row.id === first.lead.id)).toHaveLength(1);
  });

  it('attaches a webhook lead when email and phone live on different contacts', async () => {
    const [emailOwner] = await db.insert(contacts).values({
      name: 'Ada Example',
      emails: ['ada@example.test'],
      phones: [],
      contractorId,
      type: 'lead',
      status: 'new',
    }).returning();
    const [phoneOwner] = await db.insert(contacts).values({
      name: 'Someone Else',
      emails: [],
      phones: ['(415) 555-1212'],
      contractorId,
      type: 'lead',
      status: 'new',
    }).returning();

    const result = await ingestLead(contractorId, leadInput({
      identityAmbiguityPolicy: 'attach',
      source: 'webhook',
    }));
    expect(result.identityAmbiguous).toBe(true);
    expect(result.candidateIds).toEqual(expect.arrayContaining([emailOwner.id, phoneOwner.id]));
    expect([emailOwner.id, phoneOwner.id]).toContain(result.contact.id);
    expect(result.contact.tags).toEqual(expect.arrayContaining(['identity-review']));
    expect(result.lead.id).toBeTruthy();
  });

  it('does not overwrite the ranked contact identity when the webhook match is ambiguous', async () => {
    const [emailOwner] = await db.insert(contacts).values({
      name: 'Ada Example',
      emails: ['ada@example.test'],
      phones: [],
      contractorId,
      type: 'lead',
      status: 'new',
    }).returning();
    const [phoneOwner] = await db.insert(contacts).values({
      name: 'Someone Else',
      emails: ['other@example.test'],
      phones: ['(415) 555-1212'],
      contractorId,
      type: 'lead',
      status: 'new',
    }).returning();

    const result = await ingestLead(contractorId, leadInput({
      identityAmbiguityPolicy: 'attach',
      source: 'webhook',
      rawPayload: JSON.stringify({
        name: 'Ada Example',
        email: 'ada@example.test',
        phone: '(415) 555-1212',
      }),
    }));

    expect(result.identityAmbiguous).toBe(true);
    expect(result.contact.id).toBe(emailOwner.id);
    const [savedContact] = await db.select().from(contacts).where(and(
      eq(contacts.id, emailOwner.id),
      eq(contacts.contractorId, contractorId),
    ));
    const [savedPhoneOwner] = await db.select().from(contacts).where(and(
      eq(contacts.id, phoneOwner.id),
      eq(contacts.contractorId, contractorId),
    ));
    const [savedLead] = await db.select().from(leads).where(and(
      eq(leads.id, result.lead.id),
      eq(leads.contractorId, contractorId),
    ));

    expect(savedContact.name).toBe('Ada Example');
    expect(savedContact.emails).toEqual(['ada@example.test']);
    expect(savedContact.phones ?? []).toEqual([]);
    expect(savedPhoneOwner.name).toBe('Someone Else');
    expect(savedPhoneOwner.emails).toEqual(['other@example.test']);
    expect(savedPhoneOwner.phones).toEqual(['(415) 555-1212']);
    expect(savedContact.notes).toContain('Submitted phones:');
    expect(savedContact.notes).toContain('(415) 555-1212');
    expect(savedLead.message).toContain('Submitted emails: ada@example.test');
    expect(savedLead.message).toContain('Submitted phones:');
    expect(savedLead.rawPayload).toContain('ada@example.test');
    expect(savedLead.rawPayload).toContain('(415) 555-1212');
  });

  it('does not overwrite the ranked contact address when the webhook match is ambiguous', async () => {
    const [emailOwner] = await db.insert(contacts).values({
      name: 'Ada Example',
      emails: ['ada@example.test'],
      phones: [],
      address: '100 Old St, Austin, TX 78701',
      street: '100 Old St',
      city: 'Austin',
      state: 'TX',
      zip: '78701',
      contractorId,
      type: 'lead',
      status: 'new',
    }).returning();
    await db.insert(contacts).values({
      name: 'Someone Else',
      emails: ['other@example.test'],
      phones: ['(415) 555-1212'],
      address: '9 Other Rd, Dallas, TX 75201',
      street: '9 Other Rd',
      city: 'Dallas',
      state: 'TX',
      zip: '75201',
      contractorId,
      type: 'lead',
      status: 'new',
    });

    const result = await ingestLead(contractorId, leadInput({
      identityAmbiguityPolicy: 'attach',
      source: 'webhook',
      address: '200 New Ave, Houston, TX 77002',
      street: '200 New Ave',
      city: 'Houston',
      state: 'TX',
      zip: '77002',
      rawPayload: JSON.stringify({
        name: 'Ada Example',
        email: 'ada@example.test',
        phone: '(415) 555-1212',
        address: '200 New Ave, Houston, TX 77002',
        street: '200 New Ave',
        city: 'Houston',
        state: 'TX',
        zip: '77002',
      }),
    }));

    expect(result.identityAmbiguous).toBe(true);
    expect(result.contact.id).toBe(emailOwner.id);
    const [savedContact] = await db.select().from(contacts).where(and(
      eq(contacts.id, emailOwner.id),
      eq(contacts.contractorId, contractorId),
    ));
    const [savedLead] = await db.select().from(leads).where(and(
      eq(leads.id, result.lead.id),
      eq(leads.contractorId, contractorId),
    ));

    expect(savedContact.address).toBe('100 Old St, Austin, TX 78701');
    expect(savedContact.street).toBe('100 Old St');
    expect(savedContact.city).toBe('Austin');
    expect(savedContact.state).toBe('TX');
    expect(savedContact.zip).toBe('78701');
    expect(savedContact.notes).toContain('Submitted address:');
    expect(savedContact.notes).toContain('200 New Ave');
    expect(savedLead.message).toContain('Submitted address:');
    expect(savedLead.message).toContain('200 New Ave');
    expect(savedLead.rawPayload).toContain('200 New Ave');
    expect(savedLead.rawPayload).toContain('77002');
  });

  it('attaches a webhook lead when contacts share a phone but not an email', async () => {
    const [first] = await db.insert(contacts).values({
      name: 'Ada Example',
      emails: ['ada@example.test'],
      phones: ['(415) 555-1212'],
      contractorId,
      type: 'lead',
      status: 'new',
    }).returning();
    const [second] = await db.insert(contacts).values({
      name: 'Ada Example',
      emails: ['other@example.test'],
      phones: ['(415) 555-1212'],
      contractorId,
      type: 'lead',
      status: 'new',
    }).returning();

    const result = await ingestLead(contractorId, leadInput({
      identityAmbiguityPolicy: 'attach',
      emails: ['ada@example.test'],
      phones: ['(415) 555-1212'],
      source: 'webhook',
    }));
    expect(result.identityAmbiguous).toBe(true);
    expect(result.candidateIds).toEqual(expect.arrayContaining([first.id, second.id]));
    expect(result.contact.id).toBe(first.id);
    expect(result.lead.id).toBeTruthy();
    expect(result.contact.tags).toEqual(expect.arrayContaining(['identity-review']));
  });

  it('deduplicates at the 24-hour boundary, permits a later inquiry, and remembers a reused submission', async () => {
    const initial = await ingestLead(contractorId, leadInput({
      source: 'first-channel',
      submissionId: 'provider-a',
      notes: 'first note',
    }));
    await db.execute(sql`
      UPDATE leads
      SET created_at = NOW() - INTERVAL '23 hours 59 minutes 59 seconds'
      WHERE id = ${initial.lead.id} AND contractor_id = ${contractorId}
    `);

    const duplicate = await ingestLead(contractorId, leadInput({
      source: 'second-channel',
      submissionId: 'provider-b',
      emails: ['ada@example.test', 'richer@example.test'],
      notes: 'second note',
    }));
    expect(duplicate.skippedDuplicateLead).toBe(true);
    expect(duplicate.contact.notes).toContain('second note');

    // This retry has no matching person fields; the stored provider-b receipt
    // still resolves it to the retained contact and avoids a new lead.
    const retried = await ingestLead(contractorId, leadInput({
      source: 'second-channel',
      submissionId: 'provider-b',
      name: 'Unknown Lead',
      emails: [],
      phones: [],
    }));
    expect(retried.contact.id).toBe(initial.contact.id);
    expect(retried.lead.id).toBe(initial.lead.id);
    expect(retried.skippedDuplicateLead).toBe(true);

    await db.execute(sql`
      UPDATE leads
      SET created_at = NOW() - INTERVAL '24 hours 1 second'
      WHERE id = ${initial.lead.id} AND contractor_id = ${contractorId}
    `);
    const later = await ingestLead(contractorId, leadInput({ source: 'later-channel' }));
    expect(later.skippedDuplicateLead).toBe(false);
    expect(later.contact.id).toBe(initial.contact.id);
    expect(await tenantRows()).toHaveLength(2);
  });

  it('finalizes a receipt after a failure following lead insertion', async () => {
    const activityExternalId = unique('recovery-activity');
    const submissionId = unique('recovery-submission');
    const createActivity = vi.spyOn(storage, 'createActivity')
      .mockRejectedValueOnce(new Error('simulated activity persistence failure'));
    const firstInput = leadInput({
      source: 'recovery-channel',
      submissionId,
      activityExternalId,
      activityNote: 'initial capture activity',
      notes: 'initial receipt note',
    });
    await expect(ingestLead(contractorId, firstInput)).rejects.toThrow('simulated activity persistence failure');
    createActivity.mockRestore();

    const recovered = await ingestLead(contractorId, leadInput({
      source: 'recovery-channel',
      submissionId,
      activityExternalId,
      activityNote: 'initial capture activity',
      notes: 'revised receipt note',
      emails: ['ada@example.test', 'recovered@example.test'],
    }));
    const savedActivities = await db.select().from(activities).where(and(
      eq(activities.contractorId, contractorId),
      eq(activities.externalId, activityExternalId),
      eq(activities.externalSource, 'lead_capture'),
    ));
    const [savedContact] = await db.select().from(contacts).where(and(
      eq(contacts.id, recovered.contact.id),
      eq(contacts.contractorId, contractorId),
    ));

    expect(savedActivities).toHaveLength(1);
    expect(savedActivities[0].leadId).toBe(recovered.lead.id);
    expect(savedContact.notes).toContain('revised receipt note');
    expect(savedContact.emails).toEqual(expect.arrayContaining(['recovered@example.test']));
  });
});