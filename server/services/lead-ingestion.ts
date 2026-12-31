import { type Contact, type Lead } from '@shared/schema';
import { storage } from '../storage';
import { normalizePhoneForStorage, normalizePhoneForHcp, maskPhone } from '../utils/phone-normalizer';
import { workflowEngine } from '../workflow-engine';
import { toWorkflowEvent } from '../utils/workflow/entity-adapter';
import { autoAssignLead } from '../routes/assignments';
import { isIntegrationEnabledCached, cacheInvalidation } from '../services/cache';
import { housecallProService } from '../hcp/index';
import { logger } from '../utils/logger';
import { resolveHcpLeadSource } from '../utils/hcp-helpers';
import { db } from '../db';
import { leads, activities, contacts } from '@shared/schema';
import { eq, and, or, gte, desc, sql } from 'drizzle-orm';
import { logConsent, hashIp } from '../utils/consent-log';
import { normalizeAddress } from '../utils/normalize-address';
import { buildContactEnrichment, noteSubmissionKey } from '../utils/contact-enrichment';
import { buildFormattedAddress, parseAddressString } from '../utils/address';
import { syncHcpCustomerAddress } from '../scheduling/hcp-customer';
import { submissionIdentityKey, isSubmissionCreationConflict } from '../utils/submission-identity';
import {
  acquireLeadIdentityLock,
  findTwoFieldLeadIdentityContact,
  normalizeLeadIdentity,
  resolveLeadIdentityContact,
} from './lead-identity';

const log = logger('LeadIngestion');

// HCP base client throws "Housecall Pro API key not configured for tenant <id>"
// when no credential row exists. Detect that string so we can record a
// dedicated `integration_credentials_missing` skip reason instead of a
// generic API failure.
function isCredentialsMissingError(error: string | undefined): boolean {
  if (!error) return false;
  return /api key not configured/i.test(error) || /failed to get housecall pro credentials/i.test(error);
}

export interface IngestLeadInput {
  name: string;
  emails?: string[];
  phones?: string[];
  address?: string;
  street?: string;
  city?: string;
  state?: string;
  zip?: string;
  notes?: string;
  tags?: string[];

  source: string;
  message?: string;
  rawPayload?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmTerm?: string;
  utmContent?: string;
  pageUrl?: string;
  followUpDate?: Date;

  skipDuplicateLeadWithinHours?: number;
  skipAutoAssign?: boolean;
  skipHcpSync?: boolean;
  skipWorkflows?: boolean;
  skipContactMatching?: boolean;
  activityNote?: string;
  activityExternalId?: string;
  /** Stable provider submission ID; coordinates initial creation and note retries. */
  submissionId?: string;
  /**
   * Lead-capture-only identity resolution. When enabled, a contact is reused
   * only if two independent identity fields agree; it deliberately does not
   * alter the single-identifier matching used by messaging, HCP or booking.
   */
  identityPolicy?: 'two-field';
  /**
   * Webhook intake attaches an ambiguous two-field match to the ranked
   * contact instead of throwing. Other callers keep the default reject path.
   */
  identityAmbiguityPolicy?: 'reject' | 'attach';

  ipAddress?: string;
  consentMetadata?: Record<string, unknown>;
}

export interface IngestLeadResult {
  contact: Contact;
  lead: Lead;
  isNewContact: boolean;
  skippedDuplicateLead: boolean;
  identityAmbiguous: boolean;
  candidateIds: string[];
}

const IDENTITY_REVIEW_TAG = 'identity-review';

function submittedAddressSummary(input: {
  address?: string;
  street?: string;
  city?: string;
  state?: string;
  zip?: string;
}): string {
  const parts = [input.address, input.street, input.city, input.state, input.zip]
    .map((part) => part?.trim())
    .filter((part): part is string => !!part);
  return [...new Set(parts)].join(', ') || '(none)';
}

function submittedIdentitySummary(
  name: string,
  emails: string[],
  phones: string[],
  address: {
    address?: string;
    street?: string;
    city?: string;
    state?: string;
    zip?: string;
  },
): string {
  return [
    `Submitted name: ${name}`,
    `Submitted emails: ${emails.join(', ') || '(none)'}`,
    `Submitted phones: ${phones.join(', ') || '(none)'}`,
    `Submitted address: ${submittedAddressSummary(address)}`,
  ].join('; ');
}

function submittedIdentityPayload(
  name: string,
  emails: string[],
  phones: string[],
  address: {
    address?: string;
    street?: string;
    city?: string;
    state?: string;
    zip?: string;
  },
): string {
  return JSON.stringify({
    name,
    emails,
    phones,
    address: address.address,
    street: address.street,
    city: address.city,
    state: address.state,
    zip: address.zip,
  });
}

function identityReviewNote(
  candidateIds: string[],
  submittedIdentity: string,
): string {
  return `Identity review: candidate contacts ${candidateIds.join(', ')}. ${submittedIdentity}`;
}

function leadMessageWithSubmittedIdentity(
  message: string | null | undefined,
  submittedIdentity: string,
): string {
  if (!message?.trim()) return submittedIdentity;
  if (message.includes(submittedIdentity)) return message;
  return `${message}\n${submittedIdentity}`;
}

function enrichmentWithoutIdentityFields<T extends {
  emails?: string[];
  phones?: string[];
  address?: string;
  street?: string;
  city?: string;
  state?: string;
  zip?: string;
  latitude?: unknown;
  longitude?: unknown;
  lat?: unknown;
  lng?: unknown;
}>(
  input: T,
): T {
  return {
    ...input,
    emails: undefined,
    phones: undefined,
    address: undefined,
    street: undefined,
    city: undefined,
    state: undefined,
    zip: undefined,
    latitude: undefined,
    longitude: undefined,
    lat: undefined,
    lng: undefined,
  };
}

async function markIdentityReview(
  contact: Contact,
  contractorId: string,
  candidateIds: string[],
  submittedIdentity: string,
): Promise<Contact> {
  const note = identityReviewNote(candidateIds, submittedIdentity);
  const existingTags = contact.tags || [];
  const existingNotes = contact.notes || '';
  const patch: Partial<Contact> = {};
  if (!existingTags.includes(IDENTITY_REVIEW_TAG)) {
    patch.tags = [...existingTags, IDENTITY_REVIEW_TAG];
  }
  if (!existingNotes.includes(note)) {
    patch.notes = existingNotes.trim() ? `${existingNotes}\n${note}` : note;
  }
  if (Object.keys(patch).length === 0) return contact;
  const updated = await storage.updateContact(contact.id, patch, contractorId);
  return updated ?? contact;
}

async function storeSubmittedIdentityOnLead(
  lead: Lead,
  contractorId: string,
  submittedIdentity: string,
  rawPayload: string | undefined,
): Promise<Lead> {
  const patch: Partial<Lead> = {};
  const nextMessage = leadMessageWithSubmittedIdentity(lead.message, submittedIdentity);
  if (nextMessage !== (lead.message ?? '')) patch.message = nextMessage;
  if (!lead.rawPayload && rawPayload) patch.rawPayload = rawPayload;
  if (Object.keys(patch).length === 0) return lead;
  const updated = await storage.updateLead(lead.id, patch, contractorId);
  return updated ?? lead;
}

function identityResultFields(
  identityAmbiguous: boolean,
  candidateIds: string[],
): Pick<IngestLeadResult, 'identityAmbiguous' | 'candidateIds'> {
  return { identityAmbiguous, candidateIds };
}

/**
 * Fill first-touch tracking fields on a duplicate lead without replacing
 * values that were already captured. This deliberately uses one conditional
 * UPDATE instead of reading and then writing each field: duplicate webhook
 * deliveries can be processed concurrently, and the SQL expressions make
 * the fill operation safe for both races and tenant boundaries.
 *
 * A blank string is treated as missing just like NULL. The value returned by
 * RETURNING is the row that was actually saved, so callers never return the
 * pre-update duplicate snapshot.
 */
async function fillMissingLeadTracking(
  leadId: string,
  contractorId: string,
  input: Pick<IngestLeadInput, 'pageUrl' | 'utmSource' | 'utmMedium' | 'utmCampaign' | 'utmTerm' | 'utmContent'>,
): Promise<Lead | undefined> {
  const fields = [
    ['pageUrl', input.pageUrl, leads.pageUrl],
    ['utmSource', input.utmSource, leads.utmSource],
    ['utmMedium', input.utmMedium, leads.utmMedium],
    ['utmCampaign', input.utmCampaign, leads.utmCampaign],
    ['utmTerm', input.utmTerm, leads.utmTerm],
    ['utmContent', input.utmContent, leads.utmContent],
  ] as const;

  const update: Record<string, unknown> = {};
  for (const [field, incoming, column] of fields) {
    if (incoming && incoming.trim()) {
      // Treat legacy empty strings as missing while preserving a non-empty
      // attribution value exactly as stored (including surrounding whitespace).
      update[field] = sql`CASE WHEN ${column} IS NULL OR TRIM(${column}) = '' THEN ${incoming} ELSE ${column} END`;
    }
  }

  if (Object.keys(update).length === 0) return undefined;

  const result = await db.update(leads)
    .set({ ...update, updatedAt: new Date() })
    .where(and(eq(leads.id, leadId), eq(leads.contractorId, contractorId)))
    .returning();
  return result[0];
}

/**
 * Persist every provider ID that was deliberately collapsed onto a lead. This
 * is separate from contact-level receipts because an idempotent provider retry
 * must return the exact retained lead even after the normal 24-hour window.
 */
async function recordLeadSubmissionReceipt(
  leadId: string,
  contractorId: string,
  creationKey: string,
): Promise<Lead | undefined> {
  const result = await db.update(leads).set({
    submissionCreationKeys: sql`CASE
      WHEN ${creationKey} = ANY(COALESCE(${leads.submissionCreationKeys}, '{}'::text[]))
        THEN ${leads.submissionCreationKeys}
      ELSE array_append(COALESCE(${leads.submissionCreationKeys}, '{}'::text[]), ${creationKey})
    END`,
    updatedAt: new Date(),
  }).where(and(
    eq(leads.id, leadId),
    eq(leads.contractorId, contractorId),
  )).returning();
  return result[0];
}

async function recordLeadCaptureActivity(
  contractorId: string,
  contactId: string,
  leadId: string,
  input: IngestLeadInput,
): Promise<void> {
  if (!input.activityNote) return;

  if (input.activityExternalId) {
    const existing = await db.select({ id: activities.id })
      .from(activities)
      .where(and(
        eq(activities.externalId, input.activityExternalId),
        eq(activities.externalSource, 'lead_capture'),
        eq(activities.contractorId, contractorId),
      ))
      .limit(1);
    if (existing.length > 0) return;
  }

  await storage.createActivity({
    type: 'note',
    title: `Lead captured: ${input.source}`,
    content: input.activityNote,
    contactId,
    leadId,
    userId: null,
    externalId: input.activityExternalId,
    externalSource: 'lead_capture',
  }, contractorId);
}

export async function ingestLead(
  contractorId: string,
  input: IngestLeadInput
): Promise<IngestLeadResult> {
  const creationKey = submissionIdentityKey(contractorId, input);
  try {
    return await ingestLeadAttempt(contractorId, input, creationKey);
  } catch (error) {
    if (!creationKey || !isSubmissionCreationConflict(error)) throw error;
    // The unique INSERT waits for the winner to commit. Re-enter the normal
    // existing-contact path, preserving enrichment and note retry behavior.
    // Bounded to one recovery; unrelated failures must reach the caller.
    return ingestLeadAttempt(contractorId, input, creationKey);
  }
}

async function ingestLeadAttempt(
  contractorId: string,
  input: IngestLeadInput,
  creationKey?: string,
): Promise<IngestLeadResult> {
  const dedupHours = input.skipDuplicateLeadWithinHours ?? 24;

  log.info(`[phone-pipeline] lead-ingestion input phones: [${(input.phones || []).map(maskPhone).join(', ')}] — source: ${input.source}, contractor: ${contractorId}`);
  const normalizedPhones = (input.phones || [])
    .map(p => normalizePhoneForStorage(p))
    .filter(Boolean) as string[];
  log.info(`[phone-pipeline] lead-ingestion after re-normalization: [${normalizedPhones.map(maskPhone).join(', ')}]`);

  // Always recompute formatted address from structured fields when any are present,
  // so the address column stays in sync even if caller passed a stale address string.
  if (input.street || input.city || input.state || input.zip) {
    const computed = buildFormattedAddress(input.street, input.city, input.state, input.zip);
    if (computed) {
      input = { ...input, address: computed };
    }
  }

  // Normalize address via Google Places text-search before any DB writes
  if (input.address && input.address.trim()) {
    const canonical = await normalizeAddress(input.address, process.env.GOOGLE_MAPS_API_KEY);
    if (canonical) {
      input = { ...input, address: canonical };
    }
  }

  const emails = input.emails || [];
  const noteKey = noteSubmissionKey(contractorId, input);
  const twoFieldIdentity = input.identityPolicy === 'two-field'
    ? normalizeLeadIdentity({ name: input.name, emails, phones: normalizedPhones })
    : null;
  // A session advisory lock covers only the DB persistence portion below.
  // The existing HCP, workflow and assignment effects remain asynchronously
  // scheduled after it is released.
  let identityLock = twoFieldIdentity
    ? await acquireLeadIdentityLock(contractorId, twoFieldIdentity)
    : null;
  // Keyed notes are appended atomically below, not by the snapshot-based
  // enrichment builder. Unidentified/manual inquiries retain append behavior.
  const enrichmentInput = noteKey ? { ...input, notes: undefined } : input;

  try {
    // A provider retry is stronger than time-window deduplication: once an ID
    // has been attached to a retained lead, always return that exact lead.
    // Scope this durable behavior to the opt-in policy so legacy callers keep
    // their historical submission-retry behavior.
    const [submissionLead] = creationKey && twoFieldIdentity
      ? await db.select().from(leads).where(and(
          eq(leads.contractorId, contractorId),
          sql`${creationKey} = ANY(COALESCE(${leads.submissionCreationKeys}, '{}'::text[]))`,
        )).limit(1)
      : [];
    const receiptContact = submissionLead
      ? await storage.getContact(submissionLead.contactId, contractorId)
      : undefined;
    let identityAmbiguous = false;
    let candidateIds: string[] = [];
    const attachAmbiguousIdentity = input.identityAmbiguityPolicy === 'attach' && !!twoFieldIdentity;
    const submittedIdentity = submittedIdentitySummary(input.name, emails, normalizedPhones, input);
    const submittedPayload = submittedIdentityPayload(input.name, emails, normalizedPhones, input);

    if (submissionLead && receiptContact) {
      // The previous attempt may have committed the contact and lead but
      // failed before the capture activity (or a later enrichment/note update).
      // Complete only those idempotent receipt-owned writes; do not re-trigger
      // workflows, assignment or HCP effects for a provider retry.
      let finalizedContact = receiptContact;
      if (attachAmbiguousIdentity && twoFieldIdentity) {
        const resolved = await resolveLeadIdentityContact(contractorId, twoFieldIdentity);
        identityAmbiguous = resolved.ambiguous;
        candidateIds = resolved.candidateIds;
      }
      if (noteKey) {
        const seen = sql`${noteKey} = ANY(COALESCE(${contacts.noteSubmissionKeys}, '{}'::text[]))`;
        const [saved] = await db.update(contacts).set({
          notes: sql`CASE WHEN ${seen} THEN ${contacts.notes}
            WHEN NULLIF(BTRIM(${contacts.notes}), '') IS NULL THEN ${input.notes}
            ELSE ${contacts.notes} || E'\\n' || ${input.notes} END`,
          noteSubmissionKeys: sql`CASE WHEN ${seen} THEN ${contacts.noteSubmissionKeys}
            ELSE array_append(COALESCE(${contacts.noteSubmissionKeys}, '{}'::text[]), ${noteKey}) END`,
          updatedAt: sql`CASE WHEN ${seen} THEN ${contacts.updatedAt} ELSE NOW() END`,
        }).where(and(
          eq(contacts.id, finalizedContact.id),
          eq(contacts.contractorId, contractorId),
        )).returning();
        if (!saved) throw new Error('Contact disappeared while finalizing submission receipt');
        cacheInvalidation.invalidateContact(finalizedContact.id, contractorId);
        finalizedContact = saved;
      }
      const receiptEnrichmentInput = identityAmbiguous
        ? enrichmentWithoutIdentityFields(enrichmentInput)
        : enrichmentInput;
      const enrichment = buildContactEnrichment(
        finalizedContact,
        receiptEnrichmentInput,
        identityAmbiguous ? [] : normalizedPhones,
      );
      if (enrichment) {
        const updated = await storage.updateContact(finalizedContact.id, enrichment, contractorId);
        if (updated) finalizedContact = updated;
      }
      await recordLeadCaptureActivity(contractorId, finalizedContact.id, submissionLead.id, input);
      let retainedLead = submissionLead;
      if (identityAmbiguous) {
        finalizedContact = await markIdentityReview(
          finalizedContact,
          contractorId,
          candidateIds,
          submittedIdentity,
        );
        retainedLead = await storeSubmittedIdentityOnLead(
          submissionLead,
          contractorId,
          submittedIdentity,
          input.rawPayload ?? submittedPayload,
        );
      }
      return {
        contact: finalizedContact,
        lead: retainedLead,
        isNewContact: false,
        skippedDuplicateLead: true,
        ...identityResultFields(identityAmbiguous, candidateIds),
      };
    }

    const [submissionContact] = creationKey
    ? await db.select({ id: contacts.id }).from(contacts)
      .where(and(
        eq(contacts.contractorId, contractorId),
        or(
          eq(contacts.submissionCreationKey, creationKey),
          sql`${creationKey} = ANY(COALESCE(${contacts.noteSubmissionKeys}, '{}'::text[]))`,
        ),
      ))
      .limit(1)
    : [];
    // A two-field lead policy is intentionally non-bypassable. Callers may
    // exclude a notification sender before reaching ingestion, but cannot
    // accidentally turn off matching for the extracted person's identity.
    let existingContactId: string | null | undefined = submissionContact?.id;
    if (existingContactId && attachAmbiguousIdentity && twoFieldIdentity) {
      const resolved = await resolveLeadIdentityContact(contractorId, twoFieldIdentity);
      identityAmbiguous = resolved.ambiguous;
      candidateIds = resolved.candidateIds;
    }
    if (!existingContactId) {
      if (input.skipContactMatching && !twoFieldIdentity) {
        existingContactId = null;
      } else if (twoFieldIdentity && attachAmbiguousIdentity) {
        const resolved = await resolveLeadIdentityContact(contractorId, twoFieldIdentity);
        identityAmbiguous = resolved.ambiguous;
        candidateIds = resolved.candidateIds;
        existingContactId = resolved.contactId;
      } else if (twoFieldIdentity) {
        existingContactId = await findTwoFieldLeadIdentityContact(contractorId, twoFieldIdentity);
      } else {
        existingContactId = await storage.findMatchingContact(
          contractorId,
          emails.length > 0 ? emails : undefined,
          normalizedPhones.length > 0 ? normalizedPhones : undefined
        );
      }
    }

  let contact: Contact | undefined;
  let isNewContact = false;

  if (existingContactId) {
    contact = await storage.getContact(existingContactId, contractorId);

    if (contact && noteKey) {
      // Record the receipt and append the note in the same row update. CASE is
      // evaluated against the current row even when concurrent retries wait
      // for its lock. Do not rely on the earlier getContact snapshot.
      const seen = sql`${noteKey} = ANY(COALESCE(${contacts.noteSubmissionKeys}, '{}'::text[]))`;
      const [saved] = await db.update(contacts).set({
        notes: sql`CASE WHEN ${seen} THEN ${contacts.notes}
          WHEN NULLIF(BTRIM(${contacts.notes}), '') IS NULL THEN ${input.notes}
          ELSE ${contacts.notes} || E'\\n' || ${input.notes} END`,
        noteSubmissionKeys: sql`CASE WHEN ${seen} THEN ${contacts.noteSubmissionKeys}
          ELSE array_append(COALESCE(${contacts.noteSubmissionKeys}, '{}'::text[]), ${noteKey}) END`,
        updatedAt: sql`CASE WHEN ${seen} THEN ${contacts.updatedAt} ELSE NOW() END`,
      }).where(and(eq(contacts.id, contact.id), eq(contacts.contractorId, contractorId))).returning();
      if (!saved) throw new Error('Contact disappeared while recording submission notes');
      cacheInvalidation.invalidateContact(contact.id, contractorId);
      contact = saved;
    }

    // A new provider submission ID that resolved through two-field identity
    // must be remembered as well. A contact has one legacy
    // submissionCreationKey column, so additional creation receipts share the
    // existing idempotency-key array. This lets a later retry with changed
    // enrichment still find the retained contact before identity matching.
    if (
      contact
      && creationKey
      && twoFieldIdentity
      && contact.submissionCreationKey !== creationKey
    ) {
      const [saved] = await db.update(contacts).set({
        noteSubmissionKeys: sql`CASE
          WHEN ${creationKey} = ANY(COALESCE(${contacts.noteSubmissionKeys}, '{}'::text[]))
            THEN ${contacts.noteSubmissionKeys}
          ELSE array_append(COALESCE(${contacts.noteSubmissionKeys}, '{}'::text[]), ${creationKey})
        END`,
        updatedAt: new Date(),
      }).where(and(
        eq(contacts.id, contact.id),
        eq(contacts.contractorId, contractorId),
      )).returning();
      if (!saved) throw new Error('Contact disappeared while recording submission identity');
      cacheInvalidation.invalidateContact(contact.id, contractorId);
      contact = saved;
    }

    if (contact) {
      const contactLeads = await storage.getLeadsByContact(contact.id, contractorId);
      const hasAgedLeads = contactLeads.some(l => l.aged);
      if (hasAgedLeads) {
        await storage.unageLead(contact.id, contractorId);
        const reactivatedAt = new Date();
        await storage.updateContact(contact.id, { contactedAt: reactivatedAt }, contractorId);
        // Task #805: mirror the contact-level auto-contact onto the most-recent
        // open lead so per-lead speed-to-lead timing stays accurate.
        await storage.markLeadContacted(contact.id, contractorId, null as unknown as string, reactivatedAt);
        log.info(`Auto-reactivated aged leads for contact ${contact.id} due to new submission`);
      }
    }

    if (contact && dedupHours > 0) {
      const since = new Date(Date.now() - dedupHours * 60 * 60 * 1000);
      const recentLeads = await db.select({ id: leads.id })
        .from(leads)
        .where(and(
          eq(leads.contactId, contact.id),
          eq(leads.contractorId, contractorId),
          eq(leads.archived, false),
          gte(leads.createdAt, since)
        ))
        .orderBy(desc(leads.createdAt), desc(leads.id))
        .limit(1);

      if (recentLeads.length > 0) {
        const existingLead = await db.select().from(leads)
          .where(and(eq(leads.id, recentLeads[0].id), eq(leads.contractorId, contractorId)))
          .limit(1);
        log.info(`Skipping duplicate lead for contact ${contact.id} — recent lead ${recentLeads[0].id} exists within ${dedupHours}h window`);

        const duplicateEnrichmentInput = identityAmbiguous
          ? enrichmentWithoutIdentityFields(enrichmentInput)
          : enrichmentInput;
        const enrichment = buildContactEnrichment(
          contact,
          duplicateEnrichmentInput,
          identityAmbiguous ? [] : normalizedPhones,
        );
        if (enrichment) {
          log.info(`Enriching contact ${contact.id} with new fields from duplicate lead: ${Object.keys(enrichment).join(', ')}`);
          const updated = await storage.updateContact(contact.id, enrichment, contractorId);
          if (updated) contact = updated;
        }

        const savedLead = await fillMissingLeadTracking(recentLeads[0].id, contractorId, input);
        const receiptLead = creationKey && twoFieldIdentity
          ? await recordLeadSubmissionReceipt(recentLeads[0].id, contractorId, creationKey)
          : undefined;
        await recordLeadCaptureActivity(contractorId, contact.id, recentLeads[0].id, input);
        let retainedLead = receiptLead || savedLead || existingLead[0];
        if (identityAmbiguous) {
          contact = await markIdentityReview(contact, contractorId, candidateIds, submittedIdentity);
          retainedLead = await storeSubmittedIdentityOnLead(
            retainedLead,
            contractorId,
            submittedIdentity,
            input.rawPayload ?? submittedPayload,
          );
        }
        return {
          contact,
          lead: retainedLead,
          isNewContact: false,
          skippedDuplicateLead: true,
          ...identityResultFields(identityAmbiguous, candidateIds),
        };
      }
    }

    // Enrich the existing contact with any new non-empty fields from the incoming payload
    // (tags, notes, address, UTM fields, phones, emails) even when no duplicate lead exists.
    // Also promote customer/inactive contacts back to `lead` so they surface on the Leads page —
    // this covers the case where an HCP-synced customer gets a fresh inbound lead (n8n,
    // public booking, Facebook, etc.) but the type was never flipped back.
    if (contact) {
      const promote = contact.type !== 'lead';
      const promotionUpdate: Record<string, unknown> = {};
      if (promote) {
        promotionUpdate.type = 'lead';
        // Task #805: a genuinely new lead for an existing non-lead contact resets
        // the mirrored contacts.status to 'new' so it tracks the fresh open lead
        // created below (the Leads page stage derives from that lead). Widened
        // from the prior disqualified/lost-only reset to also cover re-engaged
        // active/inactive customers.
        promotionUpdate.status = 'new';
      }

      const existingEnrichmentInput = identityAmbiguous
        ? enrichmentWithoutIdentityFields(enrichmentInput)
        : enrichmentInput;
      const enrichment = buildContactEnrichment(
        contact,
        existingEnrichmentInput,
        identityAmbiguous ? [] : normalizedPhones,
      );
      const combined = enrichment || Object.keys(promotionUpdate).length > 0
        ? { ...(enrichment || {}), ...promotionUpdate }
        : null;

      if (combined) {
        log.info(`Updating existing contact ${contact.id} with fields from new lead: ${Object.keys(combined).join(', ')}${promote ? ` (promoting type ${contact.type} → lead)` : ''}`);
        const updated = await storage.updateContact(contact.id, combined as Partial<Contact>, contractorId);
        if (updated) contact = updated;
      } else if (
        !identityAmbiguous
        && normalizedPhones.length > 0
        && (!contact.phones || contact.phones.length === 0)
      ) {
        const updated = await storage.updateContact(contact.id, { phones: normalizedPhones }, contractorId);
        if (updated) contact = updated;
      }

      if (promote && contact) {
        try {
          await storage.createActivity({
            type: 'note',
            title: 'Re-engaged from customer',
            content: `Re-engaged from customer — new lead via ${input.source}`,
            contactId: contact.id,
            userId: null,
          }, contractorId);
        } catch (e) {
          log.error(`Failed to log re-engagement activity for contact ${contact.id}:`, e instanceof Error ? e.message : e);
        }
      }
    }
  }

  if (!contact) {
    contact = await storage.createContact({
      name: input.name,
      emails,
      phones: normalizedPhones,
      address: input.address,
      street: input.street,
      city: input.city,
      state: input.state,
      zip: input.zip,
      source: input.source,
      notes: identityAmbiguous
        ? [input.notes, identityReviewNote(candidateIds, submittedIdentity)].filter(Boolean).join('\n')
        : input.notes,
      ...(noteKey && { noteSubmissionKeys: [noteKey] }),
      ...(creationKey && { submissionCreationKey: creationKey }),
      tags: identityAmbiguous
        ? Array.from(new Set([...(input.tags || []), IDENTITY_REVIEW_TAG]))
        : input.tags,
      type: 'lead',
      status: 'new',
      ...(input.utmSource && { utmSource: input.utmSource }),
      ...(input.utmMedium && { utmMedium: input.utmMedium }),
      ...(input.utmCampaign && { utmCampaign: input.utmCampaign }),
      ...(input.utmTerm && { utmTerm: input.utmTerm }),
      ...(input.utmContent && { utmContent: input.utmContent }),
      ...(input.pageUrl && { pageUrl: input.pageUrl }),
      ...(input.followUpDate && { followUpDate: input.followUpDate }),
    }, contractorId);
    isNewContact = true;
  }

  const lead = await storage.createLead({
    contactId: contact.id,
    status: 'new',
    source: input.source,
    message: identityAmbiguous
      ? leadMessageWithSubmittedIdentity(input.message, submittedIdentity)
      : input.message,
    rawPayload: input.rawPayload ?? (identityAmbiguous
      ? submittedPayload
      : undefined),
    utmSource: input.utmSource,
    utmMedium: input.utmMedium,
    utmCampaign: input.utmCampaign,
    utmTerm: input.utmTerm,
    utmContent: input.utmContent,
    pageUrl: input.pageUrl,
    followUpDate: input.followUpDate,
    ...(creationKey && twoFieldIdentity && { submissionCreationKeys: [creationKey] }),
  }, contractorId);

  await recordLeadCaptureActivity(contractorId, contact.id, lead.id, input);

  if (identityAmbiguous) {
    contact = await markIdentityReview(contact, contractorId, candidateIds, submittedIdentity);
  }

  // The lock is not needed after the contact/lead/activity writes are durable.
  // Release it before starting any integration or workflow work.
  await identityLock?.release();
  identityLock = null;

  if (!input.skipWorkflows) {
    if (isNewContact) {
      workflowEngine.triggerWorkflowsForEvent('contact_created', toWorkflowEvent(contact), contractorId).catch(err => {
        log.error('Workflow trigger error (contact_created):', err instanceof Error ? err.message : err);
      });
    } else {
      workflowEngine.triggerWorkflowsForEvent('contact_updated', toWorkflowEvent(contact), contractorId).catch(err => {
        log.error('Workflow trigger error (contact_updated):', err instanceof Error ? err.message : err);
      });
    }
  }

  if (!input.skipAutoAssign) {
    autoAssignLead(lead.id, contractorId, {
      source: lead.source,
      message: lead.message,
      utmCampaign: lead.utmCampaign || null,
      status: lead.status,
      tags: contact.tags,
    }).catch(err => {
      log.error('Auto-assign error:', err instanceof Error ? err.message : err);
    });
  }

  if (!input.skipHcpSync) {
    setImmediate(async () => {
      const ctx = {
        contractorId,
        contactId: contact!.id,
        leadId: lead.id,
        source: input.source,
      };

      const recordSkip = async (reason: string, detail?: string) => {
        log.info(`HCP push skipped: reason=${reason} contractor=${ctx.contractorId} contact=${ctx.contactId} lead=${ctx.leadId} source=${ctx.source}${detail ? ` detail="${detail}"` : ''}`);
        try {
          await storage.updateLead(lead.id, { hcpSyncSkipReason: reason, hcpSyncSkipDetail: detail ?? null }, contractorId);
        } catch (e) {
          log.error(`HCP: failed to persist skip reason on lead ${lead.id}:`, e instanceof Error ? e.message : e);
        }
      };

      const recordFailure = async (reason: string, detail?: string) => {
        log.error(`HCP push failed: reason=${reason} contractor=${ctx.contractorId} contact=${ctx.contactId} lead=${ctx.leadId} source=${ctx.source} detail="${detail ?? ''}"`);
        try {
          await storage.updateLead(lead.id, { hcpSyncSkipReason: reason, hcpSyncSkipDetail: detail ?? null }, contractorId);
        } catch (e) {
          log.error(`HCP: failed to persist failure reason on lead ${lead.id}:`, e instanceof Error ? e.message : e);
        }
      };

      try {
        const hcpEnabled = await isIntegrationEnabledCached(contractorId, 'housecall-pro');
        if (!hcpEnabled) {
          await recordSkip('integration_disabled');
          return;
        }

        const contractor = await storage.getContractor(contractorId);
        if (!contractor) {
          await recordSkip('integration_disabled', 'contractor not found');
          return;
        }
        if (contractor.hcpSendLeads === false) {
          await recordSkip('send_leads_off');
          return;
        }
        const skipTags = (contractor.hcpSyncSkipTags ?? []).map(t => t.toLowerCase().trim());
        if (skipTags.length > 0 && contact && Array.isArray(contact.tags)) {
          const leadTags = (contact.tags as string[]).map(t => t.toLowerCase().trim());
          const matched = skipTags.find(tag => leadTags.includes(tag));
          if (matched) {
            await recordSkip('skip_tag_matched', `tag="${matched}"`);
            return;
          }
        }

        const freshContact = await storage.getContact(contact!.id, contractorId);
        if (!freshContact) {
          await recordSkip('integration_disabled', 'contact not found after creation');
          return;
        }

        // Build the structured service-address payload once so both the
        // new-customer and existing-customer branches can pass it through to
        // syncHcpCustomerAddress and end up with a verified `address_id` on
        // the resulting HCP lead.
        const ingestionAddressData: { street: string; city: string; state: string; zip: string; country?: string } | undefined =
          (freshContact.street || freshContact.city || freshContact.state || freshContact.zip)
            ? {
                street: freshContact.street || '',
                city: freshContact.city || '',
                state: freshContact.state || '',
                zip: freshContact.zip || '',
              }
            : (freshContact.address ? (() => {
                const parsed = parseAddressString(freshContact.address!);
                return parsed.street ? {
                  street: parsed.street,
                  city: parsed.city || '',
                  state: parsed.state || '',
                  zip: parsed.zip || '',
                } : undefined;
              })() : undefined);

        if (!freshContact.housecallProCustomerId) {
          const nameParts = freshContact.name.split(' ');
          const firstName = nameParts[0] || '';
          const lastName = nameParts.slice(1).join(' ') || '';

          let hcpCustomerId: string | undefined;
          const searchEmail = freshContact.emails?.[0];
          const searchPhone = freshContact.phones?.[0];
          // HCP rejects formatted phones (e.g. "(415) 555-1234") with
          // "Mobile number must be exactly 10 digits". Strip non-digits and
          // drop a leading 1 before sending to either search or create.
          const hcpPhone = normalizePhoneForHcp(searchPhone);

          if (!searchEmail && !searchPhone) {
            await recordSkip('no_email_or_phone');
            return;
          }

          const searchResult = await housecallProService.searchCustomers(contractorId, {
            email: searchEmail,
            phone: hcpPhone
          });
          if (searchResult.success && searchResult.data && searchResult.data.length > 0) {
            hcpCustomerId = searchResult.data[0].id;
          } else if (!searchResult.success && isCredentialsMissingError(searchResult.error)) {
            await recordSkip('integration_credentials_missing', searchResult.error);
            return;
          }

          const hcpLeadSource = await resolveHcpLeadSource(contractorId, input.source);
          if (!hcpCustomerId) {
            const hcpCustomerResult = await housecallProService.createCustomer(contractorId, {
              first_name: firstName,
              last_name: lastName,
              email: searchEmail,
              mobile_number: hcpPhone,
              lead_source: hcpLeadSource,
              notes: input.notes || undefined,
              addresses: ingestionAddressData ? [{
                street: ingestionAddressData.street,
                city: ingestionAddressData.city,
                state: ingestionAddressData.state,
                zip: ingestionAddressData.zip,
                type: 'service' as const,
              }] : undefined
            });
            if (hcpCustomerResult.success && hcpCustomerResult.data?.id) {
              hcpCustomerId = hcpCustomerResult.data.id;
            } else if (isCredentialsMissingError(hcpCustomerResult.error)) {
              await recordSkip('integration_credentials_missing', hcpCustomerResult.error);
              return;
            } else {
              await recordFailure('failed_create_customer', hcpCustomerResult.error || 'unknown error');
              return;
            }
          }

          await storage.updateContact(freshContact.id, { housecallProCustomerId: hcpCustomerId }, contractorId);

          // Sync the service address to recover the `address_id` HCP assigned
          // to it (the create response can omit the addresses array entirely),
          // and pass it through so the resulting lead is pinned to the right
          // address record. Failures here are non-fatal: we still create the
          // lead, just without `address_id`.
          let serviceAddressId: string | undefined;
          if (ingestionAddressData?.street) {
            try {
              const synced = await syncHcpCustomerAddress(contractorId, hcpCustomerId, ingestionAddressData);
              serviceAddressId = synced?.id;
            } catch (err) {
              log.warn(`HCP: address sync threw for new customer ${hcpCustomerId}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }

          const hcpLeadResult = await housecallProService.createLead(contractorId, {
            customer_id: hcpCustomerId,
            lead_source: hcpLeadSource,
            note: input.message || undefined,
            address_id: serviceAddressId,
          });
          if (hcpLeadResult.success && hcpLeadResult.data?.id) {
            log.info(`HCP: created lead ${hcpLeadResult.data.id} for customer ${hcpCustomerId} addressId=${serviceAddressId ?? '<none>'}`);
            await storage.updateLead(lead.id, {
              housecallProLeadId: hcpLeadResult.data.id,
              hcpSyncSkipReason: null,
              hcpSyncSkipDetail: null,
            }, contractorId);
          } else if (isCredentialsMissingError(hcpLeadResult.error)) {
            await recordSkip('integration_credentials_missing', hcpLeadResult.error);
          } else {
            await recordFailure('failed_create_lead', hcpLeadResult.error || 'unknown error');
          }
        } else {
          const hcpLeadSource = await resolveHcpLeadSource(contractorId, input.source);

          // Existing HCP customer: previously this branch skipped the address
          // sync entirely, which meant the resulting lead inherited the
          // customer's billing address. Run the same sync used by the
          // scheduling flow so the lead gets pinned to the right service
          // address record.
          let serviceAddressId: string | undefined;
          if (ingestionAddressData?.street) {
            try {
              const synced = await syncHcpCustomerAddress(
                contractorId,
                freshContact.housecallProCustomerId,
                ingestionAddressData,
              );
              serviceAddressId = synced?.id;
            } catch (err) {
              log.warn(`HCP: address sync threw for existing customer ${freshContact.housecallProCustomerId}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }

          const hcpLeadResult = await housecallProService.createLead(contractorId, {
            customer_id: freshContact.housecallProCustomerId,
            lead_source: hcpLeadSource,
            note: input.message || undefined,
            address_id: serviceAddressId,
          });
          if (hcpLeadResult.success && hcpLeadResult.data?.id) {
            log.info(`HCP: created lead ${hcpLeadResult.data.id} for existing customer ${freshContact.housecallProCustomerId} addressId=${serviceAddressId ?? '<none>'}`);
            await storage.updateLead(lead.id, {
              housecallProLeadId: hcpLeadResult.data.id,
              hcpSyncSkipReason: null,
              hcpSyncSkipDetail: null,
            }, contractorId);
          } else if (isCredentialsMissingError(hcpLeadResult.error)) {
            await recordSkip('integration_credentials_missing', hcpLeadResult.error);
          } else {
            await recordFailure('failed_create_lead', hcpLeadResult.error || 'unknown error');
          }
        }
      } catch (hcpError) {
        log.error(`HCP background sync error: contractor=${ctx.contractorId} contact=${ctx.contactId} lead=${ctx.leadId} source=${ctx.source}`, hcpError);
        await recordFailure('failed_create_lead', hcpError instanceof Error ? hcpError.message : String(hcpError));
      }
    });
  }

  logConsent({
    contractorId,
    contactId: contact.id,
    source: input.source,
    optInType: 'implied',
    ipHash: hashIp(input.ipAddress),
    metadata: {
      ...(input.consentMetadata ?? {}),
      source: input.source,
      leadId: lead.id,
    },
  }).catch(err => log.error('Consent log error (non-fatal):', err));

  log.info(`Ingested lead ${lead.id} for contact ${contact.id} (source=${input.source}, new=${isNewContact})`);
  return {
    contact,
    lead,
    isNewContact,
    skippedDuplicateLead: false,
    ...identityResultFields(identityAmbiguous, candidateIds),
  };
  } finally {
    await identityLock?.release();
  }
}
