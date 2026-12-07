/**
 * netsuiteSync.service.ts
 *
 * Builds the NetSuite suitelet payload from portal estimate data and posts it.
 * After NetSuite responds, stores the returned internal ID + document number
 * back on the estimates row.
 *
 * Called automatically from estimate.service.ts after create / update.
 * Safe to call even when NS_SUITELET_URL is not configured — it will skip silently.
 *
 * Phase 1: header-level fields.
 * Phase 2: line items.
 * Phase 3: freight groups (payload.freightGroups), built from estimate_freight_groups.
 */

import crypto from 'crypto';
import { eq, and, asc, inArray } from 'drizzle-orm';
import { getDb } from '../config/database.js';
import {
  estimates, estimateLineItems, estimateQuotes,
  subsidiaries, customers, contacts, currencies, projectNames, projectTypes, likelyToClose,
  departments, salesChannels, businessVerticals, businessTypes, divisionalBudgets, orderClassifications,
  accountManagers, productDevelopers, hkPartners, opsPartners, compliancePartners,
  clientIncoterms, clientShippingMethods, addresses,
  csItems, vendors, sustainabilityOptions, productClasses, productClassesEu, vendorIncoterms, factories,
  vendorAddresses, componentKitItems,
  closedLostReasons, clientPursuitAlternatives, estimateStatuses, esStatus,
  estimateFreightGroups, drayage,
  creativeRequest, creativeRequestDeck, creativeRequestSetup,
  creativeRequestAsset, creativeRequestScopeWorkItem, creativeRequestAttachment,
  users,
} from '../db/schema/index.js';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { getNsStatusForEsStatus, applyNsResponseEsStatus } from './esStatusMap.js';

// ── OAuth 1.0a TBA header builder ─────────────────────────────────────────────

function buildOAuthHeader(method: string, fullUrl: string): string | null {
  const { NS_ACCOUNT_ID, NS_CONSUMER_KEY, NS_CONSUMER_SECRET, NS_TOKEN_ID, NS_TOKEN_SECRET } = env;
  if (!NS_CONSUMER_KEY || !NS_CONSUMER_SECRET || !NS_TOKEN_ID || !NS_TOKEN_SECRET) return null;

  const timestamp = Math.floor(Date.now() / 1000).toString();
  const nonce     = crypto.randomBytes(16).toString('hex');

  // Per OAuth 1.0a spec: base URL must exclude query string; query params
  // must be merged into the normalized parameter string alongside oauth_* params.
  const urlObj  = new URL(fullUrl);
  const baseUrl = `${urlObj.protocol}//${urlObj.host}${urlObj.pathname}`;

  const urlQueryParams: Record<string, string> = {};
  urlObj.searchParams.forEach((v, k) => { urlQueryParams[k] = v; });

  const oauthParams: Record<string, string> = {
    oauth_consumer_key    : NS_CONSUMER_KEY,
    oauth_nonce           : nonce,
    oauth_signature_method: 'HMAC-SHA256',
    oauth_timestamp       : timestamp,
    oauth_token           : NS_TOKEN_ID,
    oauth_version         : '1.0',
  };

  // Merge URL query params + oauth params, sort, encode
  const paramStr = Object.entries({ ...urlQueryParams, ...oauthParams })
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');

  const baseString = [
    method.toUpperCase(),
    encodeURIComponent(baseUrl),
    encodeURIComponent(paramStr),
  ].join('&');

  const signingKey = `${encodeURIComponent(NS_CONSUMER_SECRET)}&${encodeURIComponent(NS_TOKEN_SECRET)}`;
  const signature  = crypto.createHmac('sha256', signingKey).update(baseString).digest('base64');

  const headerParts = Object.entries({ ...oauthParams, oauth_signature: signature })
    .map(([k, v]) => `${k}="${encodeURIComponent(v)}"`)
    .join(', ');

  return `OAuth realm="${NS_ACCOUNT_ID ?? ''}", ${headerParts}`;
}

// ── Formatting helpers ─────────────────────────────────────────────────────────

function formatNsDate(date: string | null | undefined): string {
  if (!date) return '';
  const [y, m, d] = date.split('-');
  return `${m}/${d}/${y}`;  // MM/DD/YYYY — DB stores zero-padded so no parseInt needed
}

// Format a timestamptz value (e.g. created_at, a JS Date) → NetSuite's MM/DD/YYYY.
// UTC components keep this deterministic and aligned with how Postgres stores timestamptz.
function formatNsDateFromTimestamp(value: Date | string | null | undefined): string {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(value);
  if (isNaN(d.getTime())) return '';
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${m}/${day}/${d.getUTCFullYear()}`;
}

// Same as above, but keeps the UTC time-of-day too → "MM/DD/YYYY HH:mm:ss" (24h, UTC).
function formatNsDateTimeFromTimestamp(value: Date | string | null | undefined): string {
  const datePart = formatNsDateFromTimestamp(value);
  if (!datePart) return '';
  const d = value instanceof Date ? value : new Date(value!);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${datePart} ${hh}:${mm}:${ss}`;
}

// Convert a stored NS internal ID string → number for NS payload, null if absent
function toNsNum(nsId: string): number | null {
  return nsId ? Number(nsId) : null;
}

// Convert a Drizzle numeric string → number for NS payload, null if absent
function toNum(val: string | number | null | undefined): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return isNaN(n) ? null : n;
}

// ── NS-ID lookup: given a portal FK id, return the netsuiteInternalId string ──

async function getNsId(table: any, portalId: number | null | undefined): Promise<string> {
  if (!portalId) return '';
  const db = getDb();
  const [row] = await db
    .select({ nsId: table.netsuiteInternalId })
    .from(table)
    .where(eq(table.id, portalId))
    .limit(1);
  return row?.nsId ?? '';
}

// Resolves a portal user id to their email, for the Created By / Last Modified By
// fields on the NS payload. Users have no `name` column (only first/last name), so
// this can't reuse getNsName — email is the stable, human-readable identifier NetSuite
// can display when the user isn't linked to an NS Employee record.
async function getUserEmail(portalId: number | null | undefined): Promise<string> {
  if (!portalId) return '';
  const db = getDb();
  const [row] = await db
    .select({ email: users.email })
    .from(users)
    .where(eq(users.id, portalId))
    .limit(1);
  return row?.email ?? '';
}

// Same lookup, but for the display label. Used for dropdowns that NetSuite also
// wants as text (Divisional Budget → custbody_divisional_budget).
async function getNsName(table: any, portalId: number | null | undefined): Promise<string> {
  if (!portalId) return '';
  const db = getDb();
  const [row] = await db
    .select({ name: table.name })
    .from(table)
    .where(eq(table.id, portalId))
    .limit(1);
  return row?.name ?? '';
}

// ── Creative Requests → the `creativeRequests` array on the estimate payload ──
//
// Creative requests are NOT a separate NetSuite call — they ride along inside the same
// estimate create/update payload, as an array of per-request objects. The NetSuite script
// resolves the requestor itself by NAME (searching customrecord_mw_wrike_requestor), so we
// send `requestor` as the display name and never a Wrike id.
//
// Deck and Setup entries carry different keys — note in particular that the deck due date
// is `dueDate1` while the setup due date is `dueDate`. Assets and scope of work are sent as
// LABEL strings (the values stored on the child rows), not internal ids.
//
// ATTACHMENTS: sent as `attachWrike` on BOTH deck and setup entries, each an array of
//   { name, url, size, type, netsuiteFileId? }
//
// One key for both request types, by explicit request. This service previously emitted
// `attachSetup` on setup entries; if the receiving restlet still reads that name, setup
// attachments will not be picked up until it is updated to read `attachWrike`. The inbound
// side still ACCEPTS both spellings (see ATTACHMENT_LIST_KEYS in routes/estimates), so a
// payload written against the old name keeps working in the other direction.
//
// A URL, never base64. The bytes already live in R2 and re-encoding a 10 MB design into the
// estimate payload would bloat every sync of every estimate; NetSuite fetches the URL and
// creates its own File Cabinet record. This mirrors `attachmentsNS`, which sends the
// estimate-level attachments in the same {name, url, size, type} shape.
//
// `netsuiteFileId` is included only when already known, so a re-sync tells NetSuite "you
// already have this file" instead of prompting a duplicate File Cabinet entry. Nothing
// writes that column back yet — it is populated by whatever consumes this payload.
//
// NOTE the URL is a public r2.dev link today, so NetSuite needs no credentials to fetch it.
// If the bucket is ever made private, this becomes a presigned URL with an expiry long
// enough for NetSuite to download inside its own retry window.
async function buildCreativeRequestsPayload(estimateId: number): Promise<Record<string, unknown>[]> {
  const db = getDb();

  // Only requests NetSuite hasn't seen yet. A request is insert-only on our side (see
  // creativeRequest.service.ts) and gets isLocked=true the first time it syncs — resending an
  // already-locked request on a later estimate save is what created duplicate custom records
  // in NetSuite, since NetSuite has no internal id to match it against and just inserts again.
  const requests = await db.select()
    .from(creativeRequest)
    .where(and(
      eq(creativeRequest.estimateId, estimateId),
      eq(creativeRequest.isLocked, false),
    ))
    .orderBy(asc(creativeRequest.id));

  if (requests.length === 0) return [];

  // One query for every request's files, rather than one per request inside the loop.
  const attachmentRows = await db.select()
    .from(creativeRequestAttachment)
    .where(inArray(creativeRequestAttachment.requestId, requests.map(r => r.id)))
    .orderBy(asc(creativeRequestAttachment.id));

  const filesByRequest: Record<number, Record<string, unknown>[]> = {};
  for (const a of attachmentRows) {
    // A row with no storage_uri has no file NetSuite could fetch — metadata arrived but the
    // upload never landed. Skipped rather than sent as an entry with an empty url.
    if (!a.storageUri) continue;
    (filesByRequest[a.requestId] ??= []).push({
      name: a.fileName,
      url : a.storageUri,
      size: a.fileSizeBytes ?? null,
      type: a.mimeType ?? '',
      ...(a.netsuiteFileId ? { netsuiteFileId: toNsNum(a.netsuiteFileId) } : {}),
    });
  }

  const out: Record<string, unknown>[] = [];

  for (const r of requests) {
    const base = {
      requestType: r.requestType,
      category   : r.category,
      requestor  : r.requestorName ?? '',   // resolved to a Wrike id by the NS script
    };

    if (r.requestType === 'deck') {
      const [d] = await db.select().from(creativeRequestDeck)
        .where(eq(creativeRequestDeck.requestId, r.id)).limit(1);

      const assets = await db.select({ value: creativeRequestAsset.assetValue })
        .from(creativeRequestAsset)
        .where(eq(creativeRequestAsset.requestId, r.id));

      out.push({
        ...base,
        dueDate1   : formatNsDate(r.dueDate),
        itemBudget : d?.itemBudget ?? '',
        firstTime  : d?.isFirstTimeClient ?? '',
        deck       : d?.includeAboutUs ?? '',   // "include About Us deck" Yes/No
        assets     : assets.map(a => a.value),
        scope      : d?.scope ?? '',
        intent     : d?.intent ?? '',
        meet       : d?.meetingDetail ?? '',
        format     : d?.formattingPref ?? '',
        dropbox    : d?.dropboxLink ?? '',
        productionApprovalDeadline: formatNsDate(d?.productionApprovalDeadline),
        notes      : d?.notes ?? '',
        attachWrike: filesByRequest[r.id] ?? [],
      });
    } else {
      const [s] = await db.select().from(creativeRequestSetup)
        .where(eq(creativeRequestSetup.requestId, r.id)).limit(1);

      const scopeWork = await db.select({ value: creativeRequestScopeWorkItem.scopeValue })
        .from(creativeRequestScopeWorkItem)
        .where(eq(creativeRequestScopeWorkItem.requestId, r.id));

      out.push({
        ...base,
        dueDate    : formatNsDate(r.dueDate),
        setups     : s?.numberOfSetups ?? null,
        scopeWork  : scopeWork.map(x => x.value),
        tracker    : s?.designTrackerLink ?? '',
        save       : s?.whereToSaveLink ?? '',
        notes      : s?.notes ?? '',
        dropbox    : s?.dropboxLink ?? '',
        item              : s?.item ?? '',
        sampleByDate      : formatNsDate(s?.sampleByDate),
        productionDate    : formatNsDate(s?.productionDate),
        numberOfItemsInKit: s?.numberOfItemsInKit ?? null,
        templateLink      : s?.templateLink ?? '',
        mondayBoardLink   : s?.mondayBoardLink ?? '',
        artworkLink       : s?.artworkLink ?? '',
        upcLink           : s?.upcLink ?? '',
        colorFormatting   : s?.colorFormatting ?? '',
        specialEffects    : s?.specialEffects ?? '',
        paperStock        : s?.paperStock ?? '',
        // Multi-selects sent as labels; NetSuite maps them to its own internal IDs.
        packagingFormat   : s?.packagingFormat ?? [],
        printing          : s?.printing ?? [],
        // Same key as the deck entry above — NOT attachSetup. See the note in the header.
        attachWrike: filesByRequest[r.id] ?? [],
      });
    }
  }

  return out;
}

// ── Payload preview (read-only) ────────────────────────────────────────────────

/**
 * Build the suitelet payload and return it WITHOUT posting anything to NetSuite.
 *
 * Exists because the payload is otherwise unobservable: syncEstimateToNetsuite logs the URL
 * and a truncated auth header but never the body, so the only way to see what NetSuite
 * receives was to actually send it — and NS_SUITELET_URL points at a live restlet, so that
 * means mutating a real NetSuite record just to inspect a field.
 *
 * Read-only: builds from the database and returns. Makes no HTTP call and writes nothing.
 */
export async function previewNsPayload(
  estimateId: number,
  mode: 'create' | 'update' | 'convert' = 'update',
): Promise<Record<string, unknown>> {
  return await buildNsPayload(estimateId, mode) as Record<string, unknown>;
}

// ── Build the suitelet payload ─────────────────────────────────────────────────

async function buildNsPayload(estimateId: number, mode: 'create' | 'update' | 'convert', lineItemIds?: number[]) {
  const db = getDb();

  // 1. Fetch estimate header
  const [est] = await db.select().from(estimates).where(eq(estimates.id, estimateId)).limit(1);
  if (!est) throw new Error(`Estimate ${estimateId} not found`);
  // NS status derived from the portal ES Status by name through es_status / estimate_statuses (see esStatusMap.ts).
  const esNs = await getNsStatusForEsStatus(est.esStatusId);

  // 2. Resolve all header-level FK → NS internal IDs in one parallel batch
  const [
    subsidiaryNsId, customerNsId, contactNsId, projectNameNsId, projectTypeNsId,
    likelyToCloseNsId, currencyNsId,
    deptNsId, channelNsId, bizVerticalNsId, businessTypeNsId,
    acctMgrNsId, hkPartnerNsId, ops1NsId, ops2NsId, complianceNsId,
    shipTermsNsId, shipMethodNsId, shipAddrNsId, billAddrNsId,
    estimateStatusNsId, closedLostReasonNsId, clientPursuitAltNsId,
    esStatusNsId, divisionalBudgetNsId, divisionalBudgetName,
    orderClassificationNsId,
    createdByNsId, createdByEmail, updatedByNsId, updatedByEmail,
  ] = await Promise.all([
    getNsId(subsidiaries,                est.subsidiaryId),
    getNsId(customers,                   est.customerId),
    getNsId(contacts,                    est.customerContactId),
    getNsId(projectNames,                est.projectNameId),
    getNsId(projectTypes,                est.projectTypeId),
    getNsId(likelyToClose,               est.likelyToCloseId),
    getNsId(currencies,                  est.sellCurrencyId),
    getNsId(departments,                 est.departmentId),
    getNsId(salesChannels,               est.salesChannelId),
    getNsId(businessVerticals,           est.businessVerticalId),
    getNsId(businessTypes,               est.businessTypeId),
    getNsId(accountManagers,             est.acctManagerId),
    getNsId(hkPartners,                  est.hkPartnerId),
    getNsId(opsPartners,                 est.opsPartner1Id),
    getNsId(opsPartners,                 est.opsPartner2Id),
    getNsId(compliancePartners,          est.compliancePartnerId),
    getNsId(clientIncoterms,             est.clientIncotermsId),
    getNsId(clientShippingMethods,       est.clientShipMethodId),
    getNsId(addresses,                   est.shippingAddressId),
    getNsId(addresses,                   est.billingAddressId),
    getNsId(estimateStatuses,            est.statusId),
    getNsId(closedLostReasons,           est.closedLostReasonId),
    getNsId(clientPursuitAlternatives,   est.clientPursuitAlternativeId),
    getNsId(esStatus,                    est.esStatusId),
    getNsId(divisionalBudgets,           est.divisionalBudgetId),
    getNsName(divisionalBudgets,         est.divisionalBudgetId),
    getNsId(orderClassifications,        est.orderClassificationId),
    getNsId(users,                       est.createdBy),
    getUserEmail(est.createdBy),
    getNsId(users,                       est.updatedBy),
    getUserEmail(est.updatedBy),
  ]);

  // Resolve NS IDs for all product developers in parallel
  const prodDevNsIds = await Promise.all(
    (est.productDeveloperIds ?? []).map(id => getNsId(productDevelopers, id))
  );

  // 3. Phase 1 payload — header fields only
  const payload: Record<string, unknown> = {
    mode,
    internalId          : est.netsuiteInternalId ?? '',
    // Always flag NetSuite that this estimate came from the new portal (create + update).
    createdFromNewPortalEstNS: true,
    // Portal user who created / last edited this estimate. NSId is the NetSuite Employee
    // internal id (only set if that portal user is linked to an NS employee record via
    // users.netsuiteInternalId); email is always sent as a human-readable fallback.
    createdByNSId       : createdByNsId,
    createdByEmailNS    : createdByEmail,
    updatedByNSId       : updatedByNsId,
    updatedByEmailNS    : updatedByEmail,
    updatedAtNS         : formatNsDateTimeFromTimestamp(est.updatedAt),
    subsidiaryNSId      : subsidiaryNsId,
    customerNSId        : customerNsId,
    customerContactNSId : contactNsId,
    customerPoNS        : est.customerPo ?? '',
    projectNameNSId     : projectNameNsId,
    projectTypeNSId     : projectTypeNsId,
    trandateNS          : formatNsDateFromTimestamp(est.createdAt),  // NS transaction date = portal created_at
    expectedCloseDateNS : formatNsDate(est.expectedCloseDate),
    promiseDateNS       : formatNsDate(est.promiseDate),
    likelyToCloseNSId   : likelyToCloseNsId,
    sellCurrencyNSId    : currencyNsId,
    projectedTotalAmtNSId: String(est.projectedTotalAmt ?? ''),
    estimatedQtyNSId    : String(est.estimatedQty ?? ''),
    adjustedPipelineAmountNS: String(est.adjustedPipeline ?? ''),
    departmentNSId      : deptNsId,
    salesChannelNSId    : channelNsId,
    businessVerticalNSId: bizVerticalNsId,
    businessTypeNSId    : businessTypeNsId,
    acctManagerNSId     : acctMgrNsId,
    productDeveloperNSIds: prodDevNsIds.filter(id => id !== '').map(Number),
    hkPartnerNSId       : hkPartnerNsId,
    opsPartner1NSId     : ops1NsId,
    opsPartner2NSId     : ops2NsId,
    compliancePartnerNSId: complianceNsId,
    clientIncotermsNSId : shipTermsNsId,
    clientShipMethodNSId: shipMethodNsId,
    shippingAddressNS   : shipAddrNsId,
    shipToNS            : est.shipTo ?? '',
    billingAddressNS    : billAddrNsId,
    billToNS            : est.billTo ?? '',
    sampleOnlyOrderNSId : est.sampleOnlyOrder ?? false,
    reOrderNSId         : est.reOrder ?? false,
    deckRequestNS       : est.deckRequest ?? false,
    artSetupRequestNS   : est.artSetupRequest ?? false,
    pkgDeckRequestNS    : est.pkgDeckRequest ?? false,
    pkgArtSetupRequestNS: est.pkgArtSetupRequest ?? false,
    bibleLinkNS                  : est.bibleLink ?? '',
    memoNS                       : est.memo ?? '',
    // Twelve Pays YES/NO flags → custbody_twelve_pays_import_frt / custbody_twelve_pays_ship_to_cust
    twelvePaysImportFrtNS        : est.twelvePaysImportFrt ?? '',
    twelvePaysShipToCustNS       : est.twelvePaysShipToCust ?? '',
    // Divisional Budget → custbody_divisional_budget (L'Oréal-only field in the UI).
    // Id for the list value, plus the label so the existing text-based script keeps
    // working. The label falls back to the free-text column when no id is selected.
    divisionalBudgetNSId         : divisionalBudgetNsId,
    divisionalBudgetNS           : divisionalBudgetName || (est.divisionalBudget ?? ''),
    // Order Classification → custbody_order_classification.
    orderClassificationNSId      : orderClassificationNsId,
    // Derived from the portal ES Status; Partially Converted yields undefined (omitted → NS left as-is).
    statusNSId                   : esNs.nsStatusId,
    esStatusNSId                 : esNs.isPartial ? undefined : esStatusNsId,
    closedLostReasonNSId         : closedLostReasonNsId,
    clientPursuitAlternativeNSId : clientPursuitAltNsId,
    projectHoldDateNS            : formatNsDate(est.projectHoldDate),
    notesClosedLostReasonNS      : est.notesClosedLostReason ?? '',
    attachmentsNS                : Array.isArray(est.attachments) ? est.attachments : [],
    // Creative Requests ride along inside this same payload — one entry per ACTIVE toggle.
    // Empty array when no toggle is on.
    creativeRequests             : await buildCreativeRequestsPayload(estimateId),
  };

  // Phase 2 – Line items (for 'convert' mode only the target lineItemIds are sent).
  // For create/update send only ACTIVE lines — soft-deleted lines are removed from
  // NetSuite separately by the delete-mode sync (deactivateLinesInNetsuite), so they
  // must never be re-sent here as if they were still active.
  const lineItemRows = await db.select().from(estimateLineItems)
    .where(
      lineItemIds && lineItemIds.length > 0
        ? inArray(estimateLineItems.id, lineItemIds)
        : and(eq(estimateLineItems.estimateId, estimateId), eq(estimateLineItems.isActive, true))
    )
    .orderBy(estimateLineItems.lineNumber);

  if (lineItemRows.length > 0) {
    // Resolve all FK → NS IDs in parallel across all line items (7 lookups per row)
    const lineNsData = await Promise.all(lineItemRows.map(li =>
      Promise.all([
        getNsId(csItems,              li.itemTypeId),            // [0]
        getNsId(vendors,              li.vendorId),               // [1]
        getNsId(currencies,           li.vendorCurrencyId),       // [2]
        getNsId(factories,            li.factoryId),              // [3]
        getNsId(productClasses,       li.productClassId),         // [4]
        getNsId(sustainabilityOptions,li.sustainabilityId),       // [5]
        getNsId(vendorIncoterms,      li.vendorIncotermsId),      // [6]
        Promise.resolve(li.shippingGroupId ?? null),               // [7] text label, not a FK lookup
        getNsId(vendors,              li.shipToVendorId),         // [8]
        getNsId(vendorAddresses,      li.shipToVendorAddrId),     // [9]
        getNsId(componentKitItems,    li.componentKitItemId),     // [10]
        getNsId(productClassesEu,     li.productClassEuId),       // [11]
      ])
    ));

    // Build lookup maps so each row knows its payload line number and its components' line numbers
    const dbIdToLineNum = new Map<number, number>();
    for (let i = 0; i < lineItemRows.length; i++) {
      dbIdToLineNum.set(lineItemRows[i].id, i + 1);
    }
    const parentToComponentLineNums = new Map<number, number[]>();
    for (const li of lineItemRows) {
      if (li.parentLineItemId !== null) {
        const compLineNum = dbIdToLineNum.get(li.id)!;
        const arr = parentToComponentLineNums.get(li.parentLineItemId!) ?? [];
        arr.push(compLineNum);
        parentToComponentLineNums.set(li.parentLineItemId!, arr);
      }
    }

    // 1-based index to match NS suitelet convention
    const lines: Record<string, unknown> = {};
    for (let i = 0; i < lineItemRows.length; i++) {
      const li = lineItemRows[i];
      const [
        itemTypeNsId, vendorNsId, vendorCurrencyNsId, factoryNsId,
        productClassNsId, sustainabilityNsId, vendorIncotermsNsId,
        shippingGroupNsId, shipToVendorNsId, shipToVendorAddrNsId,
        componentKitItemNsId, productClassEuNsId,
      ] = lineNsData[i];

      const isEu = li.countryOfDest === 'EU';

      const isComponent = li.parentLineItemId !== null;

      lines[String(i + 1)] = {
        // NS line internal id for already-synced lines; omitted for brand-new lines
        ...(li.netsuiteInternalId ? { lineId: li.netsuiteInternalId } : {}),
        // Portal DB line id — the STABLE identity NetSuite must store and echo back so
        // each line can be matched regardless of NetSuite's (churning) internal id.
        reactDbLineIdNS        : li.id,
         itemTypeIdNSId         : isComponent ? toNsNum(componentKitItemNsId) : toNsNum(itemTypeNsId),
      shortDescriptionNS     : li.shortDescription ?? '',
      descriptionNS          : li.description ?? '',
      vendorIdNSId           : toNsNum(vendorNsId),
      quantityNS             : toNum(li.quantity),
      sellPricePerUnitNS     : toNum(li.sellPricePerUnit),
      fobTargetPriceNS       : toNum(li.fobTargetPrice),
      skuMarginPctNS         : toNum(li.skuMarginPct),
      salesAmountNS          : toNum(li.salesAmount),
      excludeNS              : li.exclude ?? false,

      pickupExwFobNS         : toNum(li.pickupExwFob),
      oceanDdp               : toNum(li.oceanDdp),
      airDdp                 : toNum(li.airDdp),

      factoryIdNSId          : toNsNum(factoryNsId),
      vendorCurrencyIdNSId   : toNsNum(vendorCurrencyNsId),
      factoryCostPerUnitNS   : toNum(li.factoryCostPerUnit),
      usdFactoryCostNS       : toNum(li.usdFactoryCost),
      packingCostPerUnitNS   : toNum(li.packingCostPerUnit),
      sampleFeesNS           : toNum(li.sampleFees),
      otherPerUnitNS         : toNum(li.otherPerUnit),
      landedCostPerUnitNS    : toNum(li.landedCostPerUnit),
      extendedLandedCostNS   : toNum(li.extendedLandedCost),
      freightPerUnitNS       : toNum(li.freightPerUnit),
      dutyPctNS              : toNum(li.dutyPct),
      tariffPctNS            : toNum(li.tariffPct),
      tariffMuPctNS          : toNum(li.tariffMuPct),
      otherCostPctNS         : toNum(li.otherCostPct),
      paddingPctNS           : toNum(li.paddingPct),

      productClassIdNSId     : !isEu && productClassNsId ? Number(productClassNsId) : '',
      productClassEuIdNSId   : isEu && productClassEuNsId ? Number(productClassEuNsId) : '',
      sustainabilityIdNSId   : toNsNum(sustainabilityNsId),
      htsCodeNS              : li.htsCode ?? '',
      countryOfDestNSId      : li.countryOfDest ?? '',

      unitsPerCartonNS       : li.unitsPerCarton ?? null,
      dimLCmNS               : toNum(li.dimLCm),
      dimWCmNS               : toNum(li.dimWCm),
      dimHCmNS               : toNum(li.dimHCm),
      weightKgPerCartonNS    : toNum(li.weightKgPerCarton),
      totalCartonsNS         : li.totalCartons ?? null,
      cbmPerCartonNS         : toNum(li.cbmPerCarton),
      totalCbmNS             : toNum(li.totalCbm),
      chargeableWeightKgNS   : toNum(li.chargeableWeightKg),

      shippingGroupIdNSId    : shippingGroupNsId ?? null,
      exFactoryDateNS        : formatNsDate(li.exFactoryDate),
      vendorIncotermsIdNSId  : toNsNum(vendorIncotermsNsId),
      shipToVendorIdNSId     : toNsNum(shipToVendorNsId),
      shipToVendorAddrIdNSId : shipToVendorAddrNsId ? Number(shipToVendorAddrNsId) : '',
      notesNS                : li.notes ?? '',
      imageNS                : li.image ?? null,

        // ── Extended line fields ────────────────────────────────────────────
        selectedNS            : li.selected ?? true,
        ...(!isComponent && parentToComponentLineNums.has(li.id)
          ? { lineComponentsNS: parentToComponentLineNums.get(li.id) }
          : {}),
        previousLineIDNS      : li.previousLineId ?? null,
        additionalFeeInfoNS   : li.additionalFeeInfo ?? '',
        countryOriginNS     : li.countryOfOrigin  ?? '',
        classNSId             : isEu ? (productClassEuNsId ? Number(productClassEuNsId) : null) : (productClassNsId ? Number(productClassNsId) : null),
        classItemNSId         : isEu ? (productClassEuNsId ? Number(productClassEuNsId) : null) : (productClassNsId ? Number(productClassNsId) : null),
        vendorSKUNS           : li.vendorSku ?? '',
        shippingInstructionNS : li.shippingInstruction ?? '',
        paddingAmountNS       : toNum(li.paddingAmount),
        dutyMarkupAmountNS    : toNum(li.dutyMarkupAmount),
        convertedNS           : li.converted ?? false,
        trueTariffRateNS      : li.trueTariff ?? '',
        testingNS             : toNum(li.testing),
        freightSelectedGroupNS: li.freightSelectedGroup ?? '',
        freightPOLNS          : li.freightPol ?? '',
        freightPODNS          : li.freightPod ?? '',
        totalFreightCostNS    : toNum(li.totalFreightCost),
        freightCostPerUnitNS  : toNum(li.freightCostPerUnit),
        freightProviderNS     : li.freightProvider ?? '',
        freightNotesNS        : li.freightNotes ?? '',
        excludeFromPrintNS    : li.excludeFromPrint ?? false,
      };
    }
    payload.lines = lines;
  }

  // Phase 3 – Freight groups. itemIds (stored as line-item DB ids) are translated to the
  // 1-based payload line numbers used in `payload.lines`, so NetSuite can resolve membership.
  const freightGroupRows = await db.select().from(estimateFreightGroups)
    .where(and(
      eq(estimateFreightGroups.estimateId, estimateId),
      eq(estimateFreightGroups.isActive, true),
    ))
    .orderBy(asc(estimateFreightGroups.id));

  if (freightGroupRows.length > 0) {
    const dbIdToLineNum = new Map<number, number>();
    for (let i = 0; i < lineItemRows.length; i++) dbIdToLineNum.set(lineItemRows[i].id, i + 1);

    // Resolve drayage local ids → NetSuite recordid + name for the freight-group payload.
    const drayageIds = [...new Set(
      freightGroupRows.map(g => g.drayageId).filter((v): v is number => typeof v === 'number'),
    )];
    const drayageById = new Map<number, { nsId: string | null; name: string }>();
    if (drayageIds.length > 0) {
      const drayageRows = await db.select({
        id: drayage.id, nsId: drayage.netsuiteInternalId, name: drayage.name,
      }).from(drayage).where(inArray(drayage.id, drayageIds));
      for (const d of drayageRows) drayageById.set(d.id, { nsId: d.nsId, name: d.name });
    }

    payload.freightGroups = freightGroupRows.map(g => ({
      groupNameNS      : g.groupName ?? '',
      freightModeNS    : g.freightModeSelected ?? '',
      drayageNS        : g.drayageId != null ? (drayageById.get(g.drayageId)?.nsId ?? '') : '',
      drayageNameNS    : g.drayageId != null ? (drayageById.get(g.drayageId)?.name ?? '') : '',
      itemLinesNS      : (g.itemIds ?? [])
        .map(id => dbIdToLineNum.get(id))
        .filter((n): n is number => typeof n === 'number'),
      numItemsNS       : g.numItems ?? null,
      totalCartonsNS   : g.totalCartons ?? null,
      totalCbmNS       : toNum(g.totalCbm),
      totalWeightNS    : toNum(g.totalWeight),

      oceanLclTotalNS  : toNum(g.oceanLclTotal),
      oceanLclPerUnitNS: toNum(g.oceanLclPerUnit),
      oceanLclPOLNS    : g.oceanLclPol ?? '',
      oceanLclPODNS    : g.oceanLclPod ?? '',

      oceanFclTotalNS  : toNum(g.oceanFclTotal),
      oceanFclPerUnitNS: toNum(g.oceanFclPerUnit),
      oceanFclPOLNS    : g.oceanFclPol ?? '',
      oceanFclPODNS    : g.oceanFclPod ?? '',

      airTotalNS       : toNum(g.airTotal),
      airPerUnitNS     : toNum(g.airPerUnit),
      airPOLNS         : g.airPol ?? '',
      airPODNS         : g.airPod ?? '',

      customTotalNS    : toNum(g.customTotal),
      customPerUnitNS  : toNum(g.customPerUnit),
      customProviderNS : g.customProvider ?? '',
      customNotesNS    : g.customNotes ?? '',
    }));
  }

  return payload;
}

// ── Cascade a sync outcome to an estimate's children ────────────────────────────
//
// The estimate header, its line items and its freight groups are pushed as ONE
// suitelet call, so they share a single outcome. Mirroring the header's status onto
// each child row lets the UI show sync state — and, on failure, the same error text —
// per line item / freight group instead of only at the estimate level.
async function markEstimateChildrenSync(
  estimateId: number,
  syncStatus: 'synced' | 'failed',
  syncError : string | null,
): Promise<void> {
  const db = getDb();
  const set: Record<string, unknown> = { syncStatus, syncError };
  if (syncStatus === 'synced') set.syncedAt = new Date();

  // Creative requests are pushed in the same payload, so they share the same outcome.
  // Their status column is a separate varchar with its own error/attempt columns.
  const crSet: Record<string, unknown> = {
    syncStatus       : syncStatus,
    lastSyncError    : syncError,
    lastSyncAttemptAt: new Date(),
    updatedAt        : new Date(),
  };
  // A synced request is locked so a later estimate save can never silently overwrite it.
  if (syncStatus === 'synced') crSet.isLocked = true;

  await Promise.all([
    db.update(estimateLineItems)
      .set(set as any)
      .where(and(eq(estimateLineItems.estimateId, estimateId), eq(estimateLineItems.isActive, true))),
    db.update(estimateFreightGroups)
      .set(set as any)
      .where(and(
        eq(estimateFreightGroups.estimateId, estimateId),
        eq(estimateFreightGroups.isActive, true),
      )),
    // Only the unlocked rows — the ones this payload actually carried. A locked row
    // finished in an earlier sync (synced, or failed with its own NetSuite/Wrike error)
    // and must keep that outcome rather than inherit this estimate sync's result.
    db.update(creativeRequest)
      .set(crSet as any)
      .where(and(eq(creativeRequest.estimateId, estimateId), eq(creativeRequest.isLocked, false))),
  ]);
}

// ── ES Status names applied when an estimate is converted to a quote ──────────
// The convert flow only quotes the newly-added (unconverted) lines, so an estimate
// reaches "Converted To Quote" only once every active line has been quoted; while
// some active lines remain unconverted it sits at "Partially Converted".
const ES_STATUS_CONVERTED_TO_QUOTE = 'Converted To Quote';
const ES_STATUS_PARTIALLY_CONVERTED = 'Partially Converted';

// Resolve an es_status row id by name. Returns null if the master row is missing so
// a convert never fails just because the seed data isn't there.
async function getEsStatusIdByName(name: string): Promise<number | null> {
  const db = getDb();
  const [row] = await db
    .select({ id: esStatus.id })
    .from(esStatus)
    .where(and(eq(esStatus.name, name), eq(esStatus.isActive, true)))
    .limit(1);
  return row?.id ?? null;
}

// Map a NetSuite es_status internal id → the portal es_status row id. This is what lets
// the portal mirror whatever ES Status NetSuite set on the estimate during the convert.
async function getEsStatusIdByNsId(nsId: string): Promise<number | null> {
  const db = getDb();
  const [row] = await db
    .select({ id: esStatus.id })
    .from(esStatus)
    .where(and(eq(esStatus.netsuiteInternalId, nsId), eq(esStatus.isActive, true)))
    .limit(1);
  return row?.id ?? null;
}

// After a successful convert, mirror the estimate's ES Status from NetSuite.
// Preference order:
//   1. The es_status NetSuite reports on the converted estimate (mapped by netsuite_internal_id).
//   2. Fallback when NS omits it — "Converted To Quote" if every active line is now converted,
//      else "Partially Converted" — so the flow still works before the suitelet returns es_status.
async function applyConvertEsStatus(estimateId: number, nsEsStatusId?: string | number): Promise<void> {
  const db = getDb();

  let esStatusId: number | null = null;
  let source = '';

  // 1. Prefer NetSuite's own ES Status value (NetSuite → portal)
  if (nsEsStatusId !== undefined && nsEsStatusId !== null && String(nsEsStatusId) !== '') {
    esStatusId = await getEsStatusIdByNsId(String(nsEsStatusId));
    if (esStatusId !== null) {
      source = `netsuite(nsId=${nsEsStatusId})`;
    } else {
      logger.warn({ estimateId, nsEsStatusId }, 'NS es_status id has no matching portal es_status — falling back to computed status');
    }
  }

  // 2. Fallback — compute from how many lines were converted
  if (esStatusId === null) {
    const [remaining] = await db
      .select({ id: estimateLineItems.id })
      .from(estimateLineItems)
      .where(and(
        eq(estimateLineItems.estimateId, estimateId),
        eq(estimateLineItems.isActive, true),
        eq(estimateLineItems.converted, false),
      ))
      .limit(1);

    const targetName = remaining ? ES_STATUS_PARTIALLY_CONVERTED : ES_STATUS_CONVERTED_TO_QUOTE;
    esStatusId = await getEsStatusIdByName(targetName);
    source = `computed(${targetName})`;
  }

  if (esStatusId === null) {
    logger.warn({ estimateId }, 'Convert es_status not found — ES Status left unchanged');
    return;
  }

  await db.update(estimates)
    .set({ esStatusId, updatedAt: new Date() } as any)
    .where(eq(estimates.id, estimateId));
  logger.info({ estimateId, esStatusId, source }, 'ES Status updated after convert');
}

// ── In-flight guard ────────────────────────────────────────────────────────
//
// Tracks which estimates currently have a sync attempt running, so a double Retry
// click (or a resync racing an auto-fired save) can't fire two concurrent POSTs to
// NetSuite for the same estimate — the second call just skips instead of racing the
// first one's create/update. Node runs this check-then-add synchronously (no `await`
// in between), so it's race-free within one process.
const inFlightSyncs = new Set<number>();

// How long we wait for the Suitelet. A timeout only stops US waiting — NetSuite keeps
// processing and usually completes, so a timeout that fires too early reports a save that
// actually succeeded as failed, and its response (new line ids, creative request ids) is
// lost. Large estimates, plus the Wrike push the Suitelet runs inline, can exceed 60s.
//
//   SAVE (create / update / delete) — runs in the background after the HTTP response is
//   sent, so nothing is held open and it can wait long.
//   CONVERT — awaited INSIDE the HTTP request, which the server cuts off at requestTimeout
//   (90s, app.ts) and proxies typically near 100s. Must stay well under both.
const NS_SAVE_TIMEOUT_MS    = 180_000;
const NS_CONVERT_TIMEOUT_MS = 180_000;

export function isEstimateSyncInFlight(estimateId: number): boolean {
  return inFlightSyncs.has(estimateId);
}

// ── Public entry point ────────────────────────────────────────────────────────

export async function syncEstimateToNetsuite(
  estimateId : number,
  mode       : 'create' | 'update' | 'convert' | 'convertToExisting' = 'create',
  opts?      : { quoteId?: number; quoteNsId?: string; quoteDocumentNumber?: string; lineItemIds?: number[] },
): Promise<void> {
  if (!env.NS_SUITELET_URL) {
    logger.debug({ estimateId }, 'NS_SUITELET_URL not configured — skipping NS sync');
    return;
  }

  if (inFlightSyncs.has(estimateId)) {
    logger.warn({ estimateId, mode }, 'NS sync already in progress for this estimate — skipping duplicate attempt');
    return;
  }
  inFlightSyncs.add(estimateId);

  const db = getDb();
  const isConvert = mode === 'convert' || mode === 'convertToExisting';

  try {
    // Convert payloads (per NetSuite contract):
    //   New quote        → { mode: 'convert',           oppId }
    //   Add to existing  → { mode: 'convertToExisting', oppId, quoteId, quoteDocumentNumber }
    let payload: Record<string, unknown>;
    if (isConvert) {
      const [est] = await db.select({ netsuiteInternalId: estimates.netsuiteInternalId })
        .from(estimates).where(eq(estimates.id, estimateId)).limit(1);
      const oppId = est?.netsuiteInternalId ?? '';

      payload = mode === 'convertToExisting'
        ? {
            mode: 'convertToExisting',
            oppId,
            quoteId: opts?.quoteNsId ?? '',
            ...(opts?.quoteDocumentNumber ? { quoteDocumentNumber: opts.quoteDocumentNumber } : {}),
          }
        : { mode: 'convert', oppId };
    } else {
      payload = await buildNsPayload(estimateId, mode, opts?.lineItemIds);
    }

    // Capture the exact creative-request rows this payload includes, in the same order
    // buildCreativeRequestsPayload queried them — captured NOW, before markEstimateChildrenSync
    // (below) flips isLocked=true on a successful sync, which would make a later
    // isLocked=false re-query return nothing and silently drop the id write-back.
    const sentCreativeRequestIds = isConvert ? [] : (await db.select({ id: creativeRequest.id })
      .from(creativeRequest)
      .where(and(eq(creativeRequest.estimateId, estimateId), eq(creativeRequest.isLocked, false)))
      .orderBy(asc(creativeRequest.id))).map(r => r.id);

    // Append mode param — handle URLs that already carry query params (e.g. ?script=&deploy=)
    const url = env.NS_SUITELET_URL.includes('?')
      ? `${env.NS_SUITELET_URL}&mode=${mode}`
      : `${env.NS_SUITELET_URL}?mode=${mode}`;

    // OAuth signature must be computed over the exact request URL (including mode param)
    const authHeader = buildOAuthHeader('POST', url);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (authHeader) headers['Authorization'] = authHeader;

    logger.info({
      estimateId, mode, url,
      accountId : env.NS_ACCOUNT_ID,
      authHeader: authHeader ? authHeader.substring(0, 80) + '...' : 'MISSING — credentials not set',
    }, 'Posting estimate to NetSuite suitelet');

    const res = await fetch(url, {
      method : 'POST',
      headers,
      body   : JSON.stringify(payload),
      // Convert is awaited inside an HTTP request; create/update run in the background.
      signal : AbortSignal.timeout(isConvert ? NS_CONVERT_TIMEOUT_MS : NS_SAVE_TIMEOUT_MS),
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`NS suitelet responded ${res.status}: ${body}`);
    }

    // NS response for create/update: { id, tranId, lineIds }
    // NS response for convert:       { id, quoteId, quoteTranId, lineIds }
    const nsResp = await res.json() as {
      id?            : string;
      internalId?    : string;
      tranId?        : string;
      documentNumber?: string;
      // NetSuite sends `adjustedPipelineAmount` on the create/update response; older
      // suitelet builds used the `...NS` suffix, so accept both. May arrive as a number.
      adjustedPipelineAmount?: string | number;
      adjustedPipelineAmountNS?: string | number;
      // NS transaction date echoed back on the create/update response (MM/DD/YYYY).
      trandateNS?    : string;
      quoteId?       : string;
      quoteTranId?   : string;
      lineIds?       : (string | number)[] | Record<string, string | number>;
      // ES Status the estimate holds in NetSuite after the convert (its es_status
      // internal id). Mapped back to the portal es_status master by netsuite_internal_id.
      esStatusNSId?  : string | number;
      esStatus?      : string | number;
      // Status as NetSuite holds it after the save (RESTlet getPortalStatusInfo):
      // esStatusNsId is the derived portal value (1–5), partiallyConverted the checkbox.
      esStatusNsId?  : string | number;
      nsStatusId?    : string | number;
      partiallyConverted?: boolean | string;
      // Per-line unified Class id NetSuite resolved for each line, keyed by the same
      // 1-based line number used in the outbound `lines` payload (or a positional array).
      resolvedClassIds?: (string | number | null)[] | Record<string, string | number | null>;
      // One entry per creative request, in the same order the `creativeRequests` array
      // was sent (see buildCreativeRequestsPayload). NetSuite creates the custom record
      // and the Wrike task via its legacy suitelet and returns both ids here.
      // A request can fail on its own (e.g. the Wrike push is blocked) while the estimate
      // itself saved, so each entry carries its own success / syncStatus / message.
      creativeRequestsNS?: Array<{
        netsuiteRecordId?: string | number | null;
        wrikeTaskId?     : string | null;
        success?         : boolean;
        syncStatus?      : string | null;
        message?         : string | null;
      }>;
    };

    // Use `||` (not `??`) so empty strings fall through to the next candidate — NetSuite
    // sometimes returns tranId: "" when the document number is assigned asynchronously.
    const nsInternalId   = nsResp.id     || nsResp.internalId     || undefined;
    const documentNumber = nsResp.tranId || nsResp.documentNumber || undefined;
    // Adjusted Pipeline is returned by NetSuite on the create/update response.
    // Prefer the current key `adjustedPipelineAmount`, fall back to the legacy `...NS` key.
    const adjustedPipeline = nsResp.adjustedPipelineAmount ?? nsResp.adjustedPipelineAmountNS;
    // NS transaction date — NetSuite is the source of truth for trandate. Stored
    // as-is in whatever format NetSuite sends.
    const trandate = nsResp.trandateNS;

    logger.info({
      estimateId,
      mode,
      rawResponse    : nsResp,
      nsInternalId   : nsInternalId   ?? null,
      trandate       : nsResp.trandateNS       ?? null,      
      documentNumber : documentNumber ?? null,
      quoteId        : nsResp.quoteId    ?? null,
      quoteTranId    : nsResp.quoteTranId ?? null,
    }, 'NetSuite suitelet response received');

    if (nsInternalId && !documentNumber) {
      logger.warn({ estimateId, mode, nsInternalId, rawResponse: nsResp },
        'NetSuite returned an internal id but no document number — leaving existing documentNumber untouched');
    }

    // ── For create / update: update the estimate row ──────────────────────────
    if (!isConvert) {
      // Only write fields we actually received — never overwrite a saved internal id /
      // document number with a blank when NetSuite omits it from this response.
      const setData: Record<string, unknown> = {
        syncStatus: 'synced',
        syncError : null,
        syncedAt  : new Date(),
      };
      if (nsInternalId)   setData.netsuiteInternalId = nsInternalId;
      if (documentNumber) setData.documentNumber     = documentNumber;
      // Write back Adjusted Pipeline when NetSuite returns it (skip blank — numeric column).
      // NS may send a number; the numeric column expects a string, so coerce.
      if (adjustedPipeline !== undefined && adjustedPipeline !== null && adjustedPipeline !== '') setData.adjustedPipeline = String(adjustedPipeline);
      // Write back the NS transaction date when NetSuite returns one.
      if (trandate) setData.trandate = trandate;

      await db.update(estimates)
        .set(setData as any)
        .where(eq(estimates.id, estimateId));

      // Cascade the synced outcome to this estimate's line items + freight groups.
      // (Line NS ids are still stamped separately below — this only sets sync state.)
      await markEstimateChildrenSync(estimateId, 'synced', null);
    }

    // ── For convert / convertToExisting: save quote IDs + mark lines converted ─
    if (isConvert && opts?.quoteId) {
      // NS convert response uses { internalId, documentNumber } for the new Quote.
      // Fall back to quoteId/quoteTranId in case the suitelet uses those names.
      const quoteNsId   = nsResp.internalId     || nsResp.quoteId     || undefined;
      const quoteDocNum = nsResp.documentNumber || nsResp.quoteTranId || undefined;

      const quoteSet: Record<string, unknown> = {
        syncStatus: 'synced',
        syncError : null,
        syncedAt  : new Date(),
        updatedAt : new Date(),
      };
      if (quoteNsId)   quoteSet.quoteNetsuiteInternalId = quoteNsId;
      if (quoteDocNum) quoteSet.quoteDocumentNumber     = quoteDocNum;

      await db.update(estimateQuotes)
        .set(quoteSet as any)
        .where(eq(estimateQuotes.id, opts.quoteId));

      // Mark all quoted line items as converted, and record WHICH quote they went into so
      // the membership can be listed later and reversed if the quote is ever deleted.
      const targetIds = opts.lineItemIds ?? [];
      if (targetIds.length > 0) {
        await db.update(estimateLineItems)
          .set({ converted: true, estimateQuoteId: opts.quoteId } as any)
          .where(inArray(estimateLineItems.id, targetIds));
      }

      // Also mark the estimate as synced
      await db.update(estimates)
        .set({ syncStatus: 'synced', syncError: null, syncedAt: new Date() } as any)
        .where(eq(estimates.id, estimateId));

      // Mirror the ES Status from NetSuite now that the conversion is confirmed. Uses the
      // es_status NetSuite returns (esStatusNSId), falling back to a computed status if absent.
      // (runs after the converted=true update above so the partial/full fallback is accurate.)
      await applyConvertEsStatus(estimateId, nsResp.esStatusNsId ?? nsResp.esStatusNSId ?? nsResp.esStatus);
    }

    // ES Status as NetSuite holds it after a create/update save (partiallyConverted = true
    // sets Partially Converted). Convert modes are handled by applyConvertEsStatus above.
    if (!isConvert) await applyNsResponseEsStatus(estimateId, nsResp);

    // ── Store NS line IDs back to each line item ──────────────────────────────
    // Skip for convert modes — those lineIds belong to the Quote, not the estimate
    // line items, so stamping them would corrupt the estimate line NS ids.
    if (!isConvert && nsResp.lineIds && typeof nsResp.lineIds === 'object') {
      // All lines of the estimate (active + soft-deleted), so we know which NS ids are already
      // held. We never select by lineItemIds here — convert modes (the only caller that passes
      // them) are excluded above.
      const lineRows = await db.select({
          id                : estimateLineItems.id,
          netsuiteInternalId: estimateLineItems.netsuiteInternalId,
          isActive          : estimateLineItems.isActive,
        }).from(estimateLineItems)
        .where(eq(estimateLineItems.estimateId, estimateId))
        .orderBy(asc(estimateLineItems.lineNumber));

      // NS line ids it returned, in the order NS provided them.
      const returnedIds = (Array.isArray(nsResp.lineIds)
        ? nsResp.lineIds
        : Object.entries(nsResp.lineIds).sort(([a], [b]) => parseInt(a, 10) - parseInt(b, 10)).map(([, v]) => v)
      ).map(v => String(v)).filter(Boolean);

      // Existing lines already hold their NS id (we sent it; NetSuite keeps it) — leave them
      // alone so adding a line never renumbers the others. Only assign the *fresh* returned ids
      // (not held by any current line) to the *new* lines (active rows with no NS id yet).
      const heldIds  = new Set(lineRows.map(r => r.netsuiteInternalId).filter(Boolean));
      const freshIds = returnedIds.filter(id => !heldIds.has(id));
      const newLines = lineRows.filter(r => r.isActive && !r.netsuiteInternalId);

      if (freshIds.length !== newLines.length) {
        logger.warn({ estimateId, newLineCount: newLines.length, freshIdCount: freshIds.length, returnedIds, heldIds: [...heldIds] },
          'NS returned a different number of new line ids than new lines — some may stay unsynced');
      }

      const assignments = newLines
        .map((row, i) => ({ portalLineId: row.id, nsLineId: freshIds[i] }))
        .filter(a => !!a.nsLineId);

      if (assignments.length > 0) {
        await db.transaction(async (tx) => {
          for (const a of assignments) {
            await tx.update(estimateLineItems)
              .set({ netsuiteInternalId: a.nsLineId } as any)
              .where(eq(estimateLineItems.id, a.portalLineId));
          }
        });
      }

      logger.info({ estimateId, newLines: newLines.length, assigned: assignments.length, lineIds: nsResp.lineIds }, 'New line NS IDs stored');
    }

    // ── Store NetSuite-resolved unified Class ids back to each line item ──────
    // NetSuite resolves the Class per line and returns it as `resolvedClassIds`
    // (keyed by the same 1-based line number as the outbound `lines` payload, or a
    // positional array). Written straight into estimate_line_items.class_id — same
    // read-response-then-write-back pattern as adjustedPipelineAmountNS above.
    if (!isConvert && nsResp.resolvedClassIds && typeof nsResp.resolvedClassIds === 'object') {
      const classLineRows = await db.select({ id: estimateLineItems.id })
        .from(estimateLineItems)
        .where(eq(estimateLineItems.estimateId, estimateId))
        .orderBy(asc(estimateLineItems.lineNumber));

      const classByLineNum: Record<string, string | number | null> = Array.isArray(nsResp.resolvedClassIds)
        ? Object.fromEntries(nsResp.resolvedClassIds.map((v, i) => [String(i + 1), v]))
        : nsResp.resolvedClassIds;

      const classAssignments = classLineRows
        .map((row, i) => ({ portalLineId: row.id, classId: classByLineNum[String(i + 1)] }))
        .filter(a => a.classId !== undefined && a.classId !== null && a.classId !== '');

      if (classAssignments.length > 0) {
        await db.transaction(async (tx) => {
          for (const a of classAssignments) {
            await tx.update(estimateLineItems)
              .set({ classId: Number(a.classId) } as any)
              .where(eq(estimateLineItems.id, a.portalLineId));
          }
        });
      }

      logger.info({ estimateId, assigned: classAssignments.length }, 'Line class ids stored from NetSuite');
    }

    // ── Store NetSuite record id + Wrike task id + per-request outcome ─────────────
    // Matched positionally against sentCreativeRequestIds, captured above before this
    // sync could lock any row — same pattern as lineIds/resolvedClassIds above.
    // markEstimateChildrenSync() above has already marked every request synced + locked
    // because the estimate saved; an entry NetSuite reports as failed (e.g. the Wrike push
    // was blocked) is flipped back to failed with its error text. It stays LOCKED: NetSuite
    // already created its custom record, and buildCreativeRequestsPayload sends no record id,
    // so resending an unlocked row would create a duplicate record in NetSuite.
    if (!isConvert && Array.isArray(nsResp.creativeRequestsNS) && nsResp.creativeRequestsNS.length > 0) {
      if (sentCreativeRequestIds.length !== nsResp.creativeRequestsNS.length) {
        logger.warn({ estimateId, sent: sentCreativeRequestIds.length, returned: nsResp.creativeRequestsNS.length },
          'NS returned a different number of creativeRequestsNS entries than were sent — skipping positional match');
      } else {
        await db.transaction(async (tx) => {
          for (let i = 0; i < sentCreativeRequestIds.length; i++) {
            const entry = nsResp.creativeRequestsNS![i];

            const crSet: Record<string, unknown> = {};
            if (entry.netsuiteRecordId !== undefined && entry.netsuiteRecordId !== null && entry.netsuiteRecordId !== '') {
              crSet.netsuiteRecordId = String(entry.netsuiteRecordId);
            }
            if (entry.wrikeTaskId) crSet.wrikeTaskId = entry.wrikeTaskId;

            const entryFailed = entry.success === false
              || String(entry.syncStatus ?? '').toLowerCase() === 'failed';
            if (entryFailed) {
              crSet.syncStatus    = 'failed';
              crSet.lastSyncError = entry.message || 'NetSuite reported the creative request as failed';
              crSet.updatedAt     = new Date();
              logger.warn({ estimateId, creativeRequestId: sentCreativeRequestIds[i], error: crSet.lastSyncError },
                'Creative request failed in NetSuite');
            }

            if (Object.keys(crSet).length > 0) {
              await tx.update(creativeRequest)
                .set(crSet as any)
                .where(eq(creativeRequest.id, sentCreativeRequestIds[i]));
            }
          }
        });

        logger.info({ estimateId, count: sentCreativeRequestIds.length }, 'Creative request NetSuite/Wrike ids stored');
      }
    }

    logger.info({ estimateId, mode, nsInternalId, documentNumber, quoteId: nsResp.quoteId }, 'Estimate synced to NetSuite successfully');

  } catch (err: any) {
    const message = err?.message ?? String(err);
    logger.error({ estimateId, mode, error: message }, 'NetSuite sync failed');

    await db.update(estimates)
      .set({ syncStatus: 'failed', syncError: message } as any)
      .where(eq(estimates.id, estimateId));

    // Cascade the failure + error text to this estimate's line items + freight groups
    // so the UI can flag the specific rows that failed to sync.
    await markEstimateChildrenSync(estimateId, 'failed', message);

    // For convert modes also mark the quote row as failed
    if (isConvert && opts?.quoteId) {
      await db.update(estimateQuotes)
        .set({ syncStatus: 'failed', syncError: message, updatedAt: new Date() } as any)
        .where(eq(estimateQuotes.id, opts.quoteId));
    }
  } finally {
    inFlightSyncs.delete(estimateId);
  }
}

// ── Delete-mode sync: deactivate soft-deleted line items in NetSuite ────────────
//
// Called after a line item (or a whole estimate) is soft-deleted in the DB. Sends
// ONLY the lines whose is_active was set to false, each carrying its NetSuite line
// internal id, so the suitelet can deactivate them. Payload shape:
//
//   { mode: 'delete', internalId: <estimate NS id>, lines: { "1": { lineId, active: false } } }
//
//   internalId → estimates.netsuite_internal_id
//   lineId     → estimate_line_items.netsuite_internal_id
//
// Lines never synced to NetSuite (no netsuite_internal_id) are skipped — there is
// nothing to deactivate there. If the estimate itself was never synced, the whole
// call is skipped.
export async function deactivateLinesInNetsuite(
  estimateId: number,
  opts?: { lineItemIds?: number[]; allLines?: boolean },
): Promise<void> {
  if (!env.NS_SUITELET_URL) {
    logger.debug({ estimateId }, 'NS_SUITELET_URL not configured — skipping NS delete sync');
    return;
  }

  const db = getDb();
  const mode = 'delete';

  try {
    // The estimate must exist in NetSuite, otherwise there is nothing to deactivate there.
    const [est] = await db.select({ netsuiteInternalId: estimates.netsuiteInternalId })
      .from(estimates).where(eq(estimates.id, estimateId)).limit(1);
    const internalId = est?.netsuiteInternalId ?? '';
    if (!internalId) {
      logger.info({ estimateId }, 'Estimate not in NetSuite yet — nothing to deactivate');
      return;
    }

    // Pull the lines to deactivate: the specific ids when given (single line-item
    // delete), otherwise every line of the estimate (whole-estimate delete).
    // Normally only soft-deleted (is_active=false) lines qualify; opts.allLines
    // drops that filter for a hard delete, where the rows are still active but are
    // about to be removed and must be deactivated in NetSuite first.
    const ids = opts?.lineItemIds ?? [];
    const activeFilter = opts?.allLines ? undefined : eq(estimateLineItems.isActive, false);
    const rows = await db.select({
        id      : estimateLineItems.id,
        lineNsId: estimateLineItems.netsuiteInternalId,
      })
      .from(estimateLineItems)
      .where(
        ids.length > 0
          ? and(inArray(estimateLineItems.id, ids), activeFilter)
          : and(eq(estimateLineItems.estimateId, estimateId), activeFilter),
      )
      .orderBy(asc(estimateLineItems.lineNumber));

    // Only lines that exist in NetSuite (have a line internal id) can be deactivated there.
    const deletable = rows.filter(r => r.lineNsId);
    if (deletable.length === 0) {
      logger.info({ estimateId }, 'No NetSuite-synced soft-deleted lines to deactivate — skipping');
      return;
    }

    // 1-based keys to match the NS suitelet convention; send only active:false lines.
    const lines: Record<string, { lineId: string; active: boolean }> = {};
    deletable.forEach((r, i) => {
      lines[String(i + 1)] = { lineId: String(r.lineNsId), active: false };
    });

    const payload = { mode, internalId, lines };

    const url = env.NS_SUITELET_URL.includes('?')
      ? `${env.NS_SUITELET_URL}&mode=${mode}`
      : `${env.NS_SUITELET_URL}?mode=${mode}`;

    const authHeader = buildOAuthHeader('POST', url);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (authHeader) headers['Authorization'] = authHeader;

    logger.info({ estimateId, mode, url, internalId, lineCount: deletable.length },
      'Posting delete to NetSuite suitelet');

    const res = await fetch(url, {
      method : 'POST',
      headers,
      body   : JSON.stringify(payload),
      // Delete mode runs in the background (after the update sync), like a save.
      signal : AbortSignal.timeout(NS_SAVE_TIMEOUT_MS),
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`NS suitelet responded ${res.status}: ${body}`);
    }

    // NS confirmed deactivation — mark those lines synced.
    await db.update(estimateLineItems)
      .set({ syncStatus: 'synced', syncError: null, syncedAt: new Date() } as any)
      .where(inArray(estimateLineItems.id, deletable.map(r => r.id)));

    logger.info({ estimateId, mode, lineCount: deletable.length },
      'NetSuite line deactivation synced successfully');

  } catch (err: any) {
    const message = err?.message ?? String(err);
    logger.error({ estimateId, mode, error: message }, 'NetSuite delete sync failed');
    await db.update(estimates)
      .set({ syncStatus: 'failed', syncError: message } as any)
      .where(eq(estimates.id, estimateId));
  }
}
