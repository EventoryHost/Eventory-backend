import axios from "axios";
import { SendMessageCommand } from "@aws-sdk/client-sqs";

import Order from "../models/orders.js";
import { Events } from "../models/events.js";
import { Transaction } from "../models/transactions.js";
import { Vendor } from "../models/vendor.js";
import { Customer } from "../models/customer.js";
import AnonymousUser from "../models/anonymousUser.js";
import Message from "../models/message2.js";
import Chat from "../models/chats.js";
import adminNotification from "../models/emNotifications.js";
import customerNotification from "../models/customerNotifications.js";
import vendorNotification from "../models/vendorNotifications.js";
import generateUniqueId from "../utils/generateId.js";
import { buildPayoutsHeaders, getPayoutsBaseUrl } from "../utils/cashfreePayoutsHelper.js";
import { sendFCMNotificationToVendor, sendFCMNotificationToEm } from "../utils/firebaseNotificationUtils.js";
import { sqs } from "../config/awsConfig.js";

/**
 * Shared, idempotent recording of a confirmed customer payment.
 *
 * Both `verify-customer-payment` (browser) and the Cashfree PAYMENT_SUCCESS_WEBHOOK (server)
 * call recordCustomerPayment(), so a payment is recorded the same way, exactly once,
 * whichever path arrives first.
 */

/** A PROCESSING claim older than this is considered abandoned and can be taken over. */
export const CLAIM_STALE_MS = 5 * 60 * 1000;

export const pgTransferIdFor = (cfOrderId) => `TRN_PG_${cfOrderId}`;
export const payoutTransferIdFor = (cfOrderId, segmentIndex) => `TRN_${cfOrderId}_${segmentIndex}`;

const N = (v) => Number(v ?? 0);
const isValidINMobile = (s) => typeof s === "string" && /^[6-9]\d{9}$/.test(s);
const nonOnboardedVendorId = () =>
  process.env.IS_DEV === "true" ? "VEN04012026001126960" : "VEN05012026111140552";
const invoiceQueueUrl = () =>
  process.env.INVOICE_QUEUE_URL ||
  (process.env.IS_DEV === "true"
    ? "https://sqs.ap-south-1.amazonaws.com/637423195802/invoice-test-queue"
    : "https://sqs.ap-south-1.amazonaws.com/637423195802/invoice-queue");

/**
 * Whether a payment type settles the whole order.
 * Mirrors the rule verifyCustomerPayment has always used for paymentDetails.paymentStatus:
 * exactly "full" or "remaining", or containing "final", "last" or "late" (case-insensitive).
 * @param {unknown} paymentType
 * @returns {boolean}
 */
export function isFinalPaymentType(paymentType) {
  if (typeof paymentType !== "string") return false;
  if (paymentType === "full" || paymentType === "remaining") return true;
  const lower = paymentType.toLowerCase();
  return lower.includes("final") || lower.includes("last") || lower.includes("late");
}

/**
 * @param {unknown} paymentType
 * @returns {"Fully Paid" | "Partially Paid"}
 */
export function paymentStatusFor(paymentType) {
  return isFinalPaymentType(paymentType) ? "Fully Paid" : "Partially Paid";
}

/**
 * Find the order a payment belongs to from any of its identifiers.
 * Lookup order: orders.order_id → orders.quotation_id → events.event_id → orders.order_id = event.order_id.
 * @param {string} ref ODR… order id, quotation id, or EVTY… event id
 * @returns {Promise<object|null>} lean order document, or null
 */
export async function resolveFinalOrder(ref) {
  if (typeof ref !== "string" || ref.trim() === "" || ref === "MISSING") return null;
  const id = ref.trim();

  const byOrderId = await Order.findOne({ order_id: id }).lean();
  if (byOrderId) return byOrderId;

  const byQuotationId = await Order.findOne({ quotation_id: id }).lean();
  if (byQuotationId) return byQuotationId;

  const event = await Events.findOne({ event_id: id }).select("order_id").lean();
  if (!event?.order_id) return null;

  return (await Order.findOne({ order_id: event.order_id }).lean()) || null;
}

/** Service model for a service_id, based on its prefix. */
export const getServiceModelById = async (service_id) => {
  if (!service_id || typeof service_id !== "string") return null;
  const sid = service_id;

  if (sid.startsWith("CAT")) {
    const mod = await import("../models/caterer.js");
    return mod.default || mod.Caterer;
  } else if (sid.startsWith("DECO")) {
    const mod = await import("../models/decorator.js");
    return mod.default || mod.Decorator;
  } else if (sid.startsWith("VNP")) {
    const mod = await import("../models/venueProvider.js");
    return mod.default || mod.VenueProvider;
  } else if (sid.startsWith("PAV")) {
    const mod = await import("../models/photographerVideographer.js");
    return mod.default || mod.PhotographerVideographer;
  } else if (sid.startsWith("MKA")) {
    const mod = await import("../models/makeupArtist.js");
    return mod.default || mod.MakeupArtist;
  } else if (sid.startsWith("DJS")) {
    const mod = await import("../models/djArtist.js");
    return mod.default || mod.DjArtist;
  }
  return null;
};

/**
 * Claim the right to record a payment by inserting its PG_IN transaction with a
 * deterministic transfer_id (unique index). Returns { claimed, resumed, claim } or { outcome }.
 */
async function claimPayment({ cfOrderId, pgTransferId, claimDoc, log }) {
  // Legacy guard: payments recorded before this fix have a random PG_IN transfer_id.
  const legacy = await Transaction.findOne({
    pgOrderId: cfOrderId,
    transfer_mode: "PG_IN",
    transfer_id: { $ne: pgTransferId },
  }).select("_id").lean();
  if (legacy) return { outcome: "already_recorded" };

  try {
    await Transaction.create({ ...claimDoc, transfer_id: pgTransferId, status: "PROCESSING" });
    return { claimed: true };
  } catch (err) {
    if (err?.code !== 11000) throw err;
  }

  const existing = await Transaction.findOne({ transfer_id: pgTransferId }).lean();
  if (!existing) return { outcome: "in_progress" };
  if (existing.status === "SUCCESS") return { outcome: "already_recorded" };

  const age = Date.now() - new Date(existing.updatedAt).getTime();
  if (age < CLAIM_STALE_MS) return { outcome: "in_progress" };

  // Stale claim: take it over, but only if nobody else touched it since we read it.
  const taken = await Transaction.findOneAndUpdate(
    { transfer_id: pgTransferId, status: "PROCESSING", updatedAt: existing.updatedAt },
    { $set: { updated_on: new Date() } },
    { new: true }
  ).lean();
  if (!taken) return { outcome: "in_progress" };

  log(`Taking over stale claim ${pgTransferId} (age ${Math.round(age / 1000)}s)`);
  return { claimed: true, resumed: true, claim: taken };
}

async function currentEventFor(quotation_id) {
  if (!quotation_id) return null;
  return Events.findOne({ quotation_id }).lean();
}

/**
 * Record a confirmed customer payment exactly once.
 *
 * @param {object} input
 * @param {"verify"|"webhook"} input.source
 * @param {string} input.cfOrderId          Cashfree order_id (pay_XXXX), or ZERO_PAY_… for ₹0 payments
 * @param {object} input.cfOrder            Cashfree order object (status, order_meta, customer_details, order_tags)
 * @param {string} input.orderRef           ODR… order id, quotation id, or EVTY event id
 * @param {number} input.amount             Amount actually paid
 * @param {string} input.paymentType        "Token" | "Advance 1" | "Final Pay" | "full" | "remaining" | …
 * @param {Array}  [input.selectedBreakdowns]
 * @param {object} [input.extras]           couponCode, couponDiscount, breakdownDiscount
 * @param {string} [input.serviceId]        defaults to the order's service_id
 * @param {object} [input.serviceData]      service snapshot for the invoice message
 * @param {string} [input.customerId]
 * @param {string} [input.chatId]
 * @param {object} [input.io]               socket.io instance, or null
 * @returns {Promise<{ outcome: "recorded"|"already_recorded"|"in_progress"|"order_not_found",
 *                     event_id?: string, updated_event?: object, order_ref?: string }>}
 */
export async function recordCustomerPayment(input) {
  const {
    source = "verify",
    cfOrderId,
    cfOrder = {},
    orderRef,
    selectedBreakdowns: selected_breakdowns,
    extras = {},
    serviceId: inputServiceId,
    serviceData,
    customerId: customer_id,
    chatId: chat_id,
    io = null,
  } = input;
  const order_amount = N(input.amount);
  const payment_type = typeof input.paymentType === "string" ? input.paymentType : "";
  const { couponCode, couponDiscount, breakdownDiscount } = extras || {};
  const payment = cfOrder || {};
  const order_id = cfOrderId;
  const TAG = `[RecordPayment:${source}]`;
  const log = (msg) => console.log(`${TAG} ${msg}`);

  // ── 1. Resolve the final order ──
  const finalOrder = await resolveFinalOrder(orderRef);
  if (!finalOrder) {
    console.error(`${TAG} Final order not found for ref ${orderRef} (cf order ${cfOrderId})`);
    return { outcome: "order_not_found", order_ref: orderRef };
  }
  log(`Found order ${finalOrder.order_id} for ref ${orderRef}, cf order ${cfOrderId}, type ${payment_type}, amount ${order_amount}`);

  const quotation_id = finalOrder.quotation_id;
  const internalOrderId = finalOrder.order_id;
  const vendor_id = finalOrder.vendor_id;
  const em_id = finalOrder.em_id;
  const service_id = inputServiceId || finalOrder.service_id || finalOrder.vendor_segments?.[0]?.service_id || "";

  // ── 2. Resolve the customer (idempotent) ──
  let finalCustomerId = customer_id || finalOrder.customer_id;

  if (finalCustomerId && finalCustomerId.startsWith("ANON")) {
    try {
      const anonUser = await AnonymousUser.findOne({ anon_id: finalCustomerId });
      if (anonUser?.converted_user_id) {
        log(`Resolved anonymous user ${finalCustomerId} to ${anonUser.converted_user_id}`);
        await Order.findOneAndUpdate(
          { order_id: finalOrder.order_id },
          { $set: { customer_id: anonUser.converted_user_id } }
        );
        finalCustomerId = anonUser.converted_user_id;
        finalOrder.customer_id = finalCustomerId;
      }
    } catch (err) {
      console.error(`${TAG} Error resolving anonymous user:`, err);
    }
  } else if (customer_id && customer_id !== finalOrder.customer_id) {
    log(`Authenticated user mismatch. Updating order ${finalOrder.order_id} to customer_id ${customer_id}`);
    await Order.findOneAndUpdate(
      { order_id: finalOrder.order_id },
      { $set: { customer_id: customer_id } }
    );
    finalCustomerId = customer_id;
    finalOrder.customer_id = finalCustomerId;
  }

  // Pre-resolve the event ID so transactions carry it.
  const existingEventForEarlyId = await Events.findOne({ quotation_id }).select("event_id").lean();
  let event_id = existingEventForEarlyId?.event_id || generateUniqueId("EVTY");

  // ── 3. Claim (real Cashfree payments only; ₹0 payments use a unique dummy ID) ──
  const tracksClaim = order_amount > 0 && !!cfOrderId;
  const pgTransferId = tracksClaim ? pgTransferIdFor(cfOrderId) : null;

  if (tracksClaim) {
    const claim = await claimPayment({
      cfOrderId,
      pgTransferId,
      log,
      claimDoc: {
        quotation_id: quotation_id || "UNKNOWN",
        event_id,
        internalOrderId: internalOrderId || "UNKNOWN",
        vendor_id: vendor_id || finalOrder.vendor_segments?.[0]?.vendor_id || "UNKNOWN",
        customer_id: finalCustomerId || "UNKNOWN",
        service_id: service_id || "UNKNOWN",
        pgOrderId: cfOrderId,
        pgStatus: payment.order_status,
        transfer_amount: order_amount,
        transfer_mode: "PG_IN",
        payment_type,
        paymentDetails: {
          customerPayable: {
            total: finalOrder?.paymentDetails?.customerPayable?.total ?? 0,
            baseAmount: finalOrder?.paymentDetails?.customerPayable?.baseAmount ?? 0,
            convenienceFee: finalOrder?.paymentDetails?.customerPayable?.convenienceFee ?? 0,
            taxOnConvenience: finalOrder?.paymentDetails?.customerPayable?.taxOnConvenience ?? 0,
          },
          vendorReceivable: {
            total: finalOrder?.paymentDetails?.vendorReceivable?.total ?? 0,
            baseAmount: finalOrder?.paymentDetails?.vendorReceivable?.baseAmount ?? 0,
            commission: finalOrder?.paymentDetails?.vendorReceivable?.commission ?? 0,
            taxOnCommission: finalOrder?.paymentDetails?.vendorReceivable?.taxOnCommission ?? 0,
          },
        },
      },
    });

    if (claim.outcome) {
      log(`cf order ${cfOrderId}: ${claim.outcome}`);
      const ev = await currentEventFor(quotation_id);
      return { outcome: claim.outcome, event_id: ev?.event_id, updated_event: ev };
    }
    if (claim.resumed && claim.claim?.event_id) {
      event_id = existingEventForEarlyId?.event_id || claim.claim.event_id;
    }
    log(`Claimed ${pgTransferId}`);
  }

  // ── 4. Lookups ──
  let customerDoc = null;
  if (finalCustomerId && !finalCustomerId.startsWith("ANON")) {
    customerDoc = await Customer.findOne({ customer_id: finalCustomerId }).lean();
  }
  const customerEmail = customerDoc?.email_address || customerDoc?.email || finalOrder?.customer_email || payment?.customer_details?.customer_email || "";
  const customerPhone = customerDoc?.mobile_number || customerDoc?.customer_contact_number || finalOrder?.customer_contact_number || payment?.customer_details?.customer_phone || "0000000000";
  let customerName = customerDoc?.customer_name || customerDoc?.name || finalOrder?.customer_name || payment?.customer_details?.customer_name || "Customer";

  const vendorDoc = await Vendor.findOne({ vendor_id: vendor_id }).lean();
  const ServiceModel = await getServiceModelById(service_id);
  const serviceDoc = ServiceModel ? await ServiceModel.findOne({ service_id: service_id }).lean() : null;

  // ── 5. Vendor payout records (deterministic transfer_ids) ──
  const vendorSegments = (finalOrder.vendor_segments && finalOrder.vendor_segments.length > 0)
    ? finalOrder.vendor_segments
    : [{
      vendor_id: vendor_id,
      service_id: service_id,
      vendor_name: vendorDoc?.vendor_name || "Vendor",
      paymentDetails: finalOrder.paymentDetails,
      paymentBreakdowns: finalOrder.paymentBreakdowns
    }];

  log(`Distributing payout across ${vendorSegments.length} segment(s) for milestone: ${payment_type}`);

  const selectedPayoutsMap = new Map();
  if (selected_breakdowns && selected_breakdowns.length > 0) {
    for (const sb of selected_breakdowns) {
      const sid = sb.service_id;
      if (!selectedPayoutsMap.has(sid)) selectedPayoutsMap.set(sid, 0);

      const matchSeg = vendorSegments.find(s => s.service_id === sid);
      const matchBreakdown = matchSeg?.paymentBreakdowns?.find(b => b.name === sb.name);

      let netBreakdownAmount = sb.amount;
      if (matchBreakdown) {
        const base = Number(matchBreakdown.vendor_base_amount || matchBreakdown.amount || 0);
        const comm = Number(matchBreakdown.vendor_commission || 0);
        netBreakdownAmount = Math.max(0, base - comm);
      }

      selectedPayoutsMap.set(sid, selectedPayoutsMap.get(sid) + netBreakdownAmount);
    }
  }

  // Payouts this payment already assigned to earlier segments of the same service.
  // Payouts of this cfOrderId are excluded from the DB sum (so a resumed run computes the
  // same shares) and added back here, which keeps the pre-fix math for shared service_ids.
  const thisPaymentPayoutsByService = new Map();
  const NON_ONBOARDED_VENDOR_ID = nonOnboardedVendorId();

  for (const [segmentIndex, segment] of vendorSegments.entries()) {
    const segVendorId = segment.vendor_id;
    const segServiceId = segment.service_id;
    const segVendorName = segment.vendor_name || "Vendor";

    const segReceivable = Number(segment.paymentDetails?.vendorReceivable?.total ?? 0);

    const segPreviousPayouts = await Transaction.find({
      quotation_id: quotation_id,
      service_id: segServiceId,
      internalOrderId: internalOrderId,
      transfer_mode: { $ne: "PG_IN" },
      pgOrderId: { $ne: order_id },
      status: { $nin: ["FAILED", "REVERSED", "CANCELLED"] }
    }).lean();

    const segAlreadyPaid =
      segPreviousPayouts.reduce((sum, txn) => sum + (Number(txn.transfer_amount) || 0), 0) +
      (thisPaymentPayoutsByService.get(segServiceId) || 0);
    const segMaxAllowed = Math.max(0, segReceivable - segAlreadyPaid);

    let segPayoutAmount = 0;

    if (selected_breakdowns && selected_breakdowns.length > 0) {
      segPayoutAmount = selectedPayoutsMap.get(segServiceId) || 0;
    } else if (payment_type === "full") {
      segPayoutAmount = segReceivable;
    } else if (payment_type === "remaining" || payment_type.toLowerCase().includes("last") || payment_type.toLowerCase().includes("final") || payment_type.toLowerCase().includes("late")) {
      segPayoutAmount = Number(segMaxAllowed.toFixed(2));
    } else {
      const milestone = (segment.paymentBreakdowns || []).find(b => b.name === payment_type);
      if (milestone) {
        const netMilestone = Math.max(0, (Number(milestone.vendor_base_amount || milestone.amount) || 0) - (Number(milestone.vendor_commission) || 0));
        const calcAmount = netMilestone > 0 ? netMilestone : (Number(milestone.amount) || 0);
        segPayoutAmount = Math.min(calcAmount, segMaxAllowed);
        segPayoutAmount = Number(segPayoutAmount.toFixed(2));
      }
    }

    log(`Segment ${segServiceId}: Receivable=${segReceivable}, AlreadyPaid=${segAlreadyPaid}, Share=${segPayoutAmount}`);

    if (segPayoutAmount <= 0) continue;

    const SegServiceModel = await getServiceModelById(segServiceId);
    const segServiceDoc = SegServiceModel ? await SegServiceModel.findOne({ service_id: segServiceId }) : null;
    if (!segServiceDoc) {
      console.error(`${TAG} Segment service ${segServiceId} not found. Skipping segment payout.`);
      continue;
    }

    const segBank = segServiceDoc.bank_details || {};
    const segHasBank = !!(segBank.account_number && segBank.ifsc);
    const segHasUpi = !!segBank.upi_id;
    const segBankValid = segHasBank || segHasUpi;

    const segBeneficiaryId = segBank.beneficiary_id || generateUniqueId("BENE");
    if (!segBank.beneficiary_id && SegServiceModel) {
      await SegServiceModel.updateOne({ service_id: segServiceId }, { $set: { "bank_details.beneficiary_id": segBeneficiaryId } });
    }

    const segPayoutMode = segHasBank ? "imps" : (segHasUpi ? "upi" : "imps");
    const segTransferId = order_id ? payoutTransferIdFor(order_id, segmentIndex) : generateUniqueId("TRN");

    // 1. Payout INIT record, inserted once
    const upsert = await Transaction.updateOne(
      { transfer_id: segTransferId },
      {
        $setOnInsert: {
          quotation_id,
          event_id,
          internalOrderId,
          vendor_id: segVendorId,
          customer_id: finalCustomerId,
          service_id: segServiceId,
          pgOrderId: order_id,
          pgStatus: payment.order_status || null,
          status: "INIT",
          transfer_amount: segPayoutAmount,
          transfer_mode: segPayoutMode.toUpperCase(),
          beneficiary_id: segBeneficiaryId,
          payment_type,
          paymentDetails: {
            customerPayable: finalOrder.paymentDetails?.customerPayable,
            vendorReceivable: segment.paymentDetails?.vendorReceivable
          }
        }
      },
      { upsert: true }
    );
    const inserted = upsert.upsertedCount === 1;
    const existingPayout = inserted ? null : await Transaction.findOne({ transfer_id: segTransferId }).lean();
    const payoutAmount = inserted ? segPayoutAmount : Number(existingPayout?.transfer_amount ?? segPayoutAmount);
    const payoutBeneficiaryId = existingPayout?.beneficiary_id || segBeneficiaryId;
    thisPaymentPayoutsByService.set(segServiceId, (thisPaymentPayoutsByService.get(segServiceId) || 0) + payoutAmount);

    const shouldTransfer =
      segBankValid &&
      segVendorId !== NON_ONBOARDED_VENDOR_ID &&
      (inserted || (existingPayout?.status === "INIT" && !existingPayout?.cf_transfer_id));

    if (!inserted) log(`Payout ${segTransferId} already exists (status ${existingPayout?.status}). Transfer ${shouldTransfer ? "will be retried" : "skipped"}.`);
    if (!shouldTransfer) continue;

    const pBase = getPayoutsBaseUrl();
    const pHeaders = buildPayoutsHeaders();

    // 2. Beneficiary check/create in Cashfree
    try {
      await axios.get(`${pBase}/beneficiary`, { headers: pHeaders, params: { beneficiary_id: payoutBeneficiaryId } });
    } catch (e) {
      if (e?.response?.status === 404) {
        try {
          const inst = segHasBank
            ? { bank_account_number: segBank.account_number, bank_ifsc: segBank.ifsc }
            : { vpa: segBank.upi_id };
          await axios.post(`${pBase}/beneficiary`, {
            beneficiary_id: payoutBeneficiaryId,
            beneficiary_name: segServiceDoc.business_details?.business_registration_name || segVendorName,
            beneficiary_instrument_details: inst,
            beneficiary_contact_details: {
              beneficiary_email: segServiceDoc.business_details?.business_email || "noreply@eventory.in",
              beneficiary_phone: (segServiceDoc.basic_details?.service_contact_number || "0000000000").replace(/\D/g, "").slice(-10),
              beneficiary_country_code: "+91"
            }
          }, { headers: pHeaders });
        } catch (beneErr) {
          console.error(`${TAG} Failed to create beneficiary for ${segServiceId}:`, beneErr?.response?.data || beneErr.message);
        }
      }
    }

    // 3. Cashfree transfer (Cashfree also rejects a duplicate transfer_id)
    try {
      const tResp = await axios.post(`${pBase}/transfers`, {
        transfer_id: segTransferId,
        transfer_amount: payoutAmount,
        beneficiary_details: { beneficiary_id: payoutBeneficiaryId },
        transfer_mode: segPayoutMode
      }, { headers: pHeaders });

      const tData = tResp?.data || {};
      await Transaction.findOneAndUpdate(
        { transfer_id: segTransferId },
        {
          $set: {
            cf_transfer_id: tData.cf_transfer_id || null,
            status: tData.status || "SUCCESS",
            transfer_utr: tData.transfer_utr || null,
            updated_on: new Date()
          }
        }
      );
      log(`Payout initiated for ${segServiceId}: ${payoutAmount}`);
    } catch (tErr) {
      console.error(`${TAG} Transfer failure for ${segServiceId}:`, tErr?.response?.data || tErr.message);
      await Transaction.findOneAndUpdate(
        { transfer_id: segTransferId },
        { $set: { status: "FAILED_INIT", updated_on: new Date() } }
      );
    }
  }

  // ── 6. Order update (plain $set, safe to repeat) ──
  const vendorName = vendorSegments[0]?.vendor_name || "Vendor(s)";
  customerName = finalOrder?.customer_name || customerName || "Customer";
  const receivableFromOrder = Number(finalOrder?.paymentDetails?.vendorReceivable?.total || 0);
  const orderPaymentStatus = paymentStatusFor(payment_type);

  await Order.findOneAndUpdate(
    { order_id: internalOrderId },
    {
      $set: {
        paymentDetails: {
          paymentStatus: orderPaymentStatus,
          customerPayable: finalOrder.paymentDetails?.customerPayable,
          vendorReceivable: finalOrder.paymentDetails?.vendorReceivable,
          transactionId: order_id
        }
      }
    }
  );

  if (selected_breakdowns && selected_breakdowns.length > 0) {
    const orderDocForSave = await Order.findOne({ order_id: internalOrderId });
    if (orderDocForSave && orderDocForSave.vendor_segments) {
      for (const sb of selected_breakdowns) {
        const seg = orderDocForSave.vendor_segments.find(s => s.service_id === sb.service_id);
        if (seg && seg.paymentBreakdowns) {
          const bk = seg.paymentBreakdowns.find(b => b.name === sb.name);
          if (bk) {
            bk.status = "Paid";
            bk.paid_at = new Date();
            bk.transaction_id = order_id;
            bk.payout_status = "Processing";
          }
        }
      }
      if (orderDocForSave.paymentBreakdowns) {
        for (const sb of selected_breakdowns) {
          const bk = orderDocForSave.paymentBreakdowns.find(b => b.name === sb.name);
          if (bk && bk.status !== "Paid") {
            bk.status = "Paid";
            bk.paid_at = new Date();
            bk.transaction_id = order_id;
          }
        }
      }
      await orderDocForSave.save();
    }
  } else if (payment_type && payment_type !== "full" && payment_type !== "remaining") {
    await Order.findOneAndUpdate(
      { order_id: internalOrderId },
      {
        $set: {
          "paymentBreakdowns.$[elem].status": "Paid",
          "paymentBreakdowns.$[elem].paid_at": new Date(),
          "vendor_segments.$[].paymentBreakdowns.$[elem].status": "Paid",
          "vendor_segments.$[].paymentBreakdowns.$[elem].paid_at": new Date()
        },
      },
      { arrayFilters: [{ "elem.name": payment_type }] }
    );
    log(`Marked breakdown "${payment_type}" as Paid for order ${internalOrderId} and all segments`);
  } else if (payment_type === "full" || payment_type === "remaining") {
    await Order.updateOne(
      { order_id: internalOrderId },
      {
        $set: {
          "paymentBreakdowns.$[].status": "Paid",
          "paymentBreakdowns.$[].paid_at": new Date(),
          "vendor_segments.$[].paymentBreakdowns.$[].status": "Paid",
          "vendor_segments.$[].paymentBreakdowns.$[].paid_at": new Date()
        }
      }
    );
  }

  // ── 7. Event update (guarded, applied at most once per cfOrderId) or creation ──
  const methodPaymentId = payment.cf_order_id || order_id;
  const knownPaymentIds = [...new Set([payment.cf_order_id, order_id].filter(Boolean).map(String))];
  const methodDetail = {
    channel: payment?.order_meta?.payment_methods || "Online",
    cf_payment_id: methodPaymentId,
    payment_amount: Number(order_amount),
    payment_completion_time: new Date(),
    payment_status: "SUCCESS",
    payment_group: payment_type,
  };

  const existingEvent = await Events.findOne({ quotation_id: quotation_id }).lean();
  let applied = false;
  let createdEvent = null;

  if (existingEvent) {
    event_id = existingEvent.event_id;
    log(`Existing event found: ${event_id}. Updating payment amounts...`);

    const updateData = {
      $inc: { already_paid_amount: Number(order_amount) },
      $set: {
        payment_details: {
          customerPayable: {
            ...(existingEvent.payment_details?.customerPayable || {}),
            couponCode: couponCode || existingEvent.payment_details?.customerPayable?.couponCode || null,
            couponDiscount: N(couponDiscount) || N(existingEvent.payment_details?.customerPayable?.couponDiscount || 0),
            breakdownDiscount: N(breakdownDiscount) || N(existingEvent.payment_details?.customerPayable?.breakdownDiscount || 0),
            discountAmount: N(couponDiscount) + N(breakdownDiscount) || N(existingEvent.payment_details?.customerPayable?.discountAmount || 0),
          },
          vendorReceivable: {
            ...(existingEvent.payment_details?.vendorReceivable || {}),
            total: (payment_type.toLowerCase().includes("late") || payment_type === "remaining")
              ? (Number(receivableFromOrder) || existingEvent.payment_details?.vendorReceivable?.total)
              : (existingEvent.payment_details?.vendorReceivable?.total),
          }
        }
      },
      $push: { payment_method_details: methodDetail }
    };

    const updateOptions = {};
    if (payment_type === "remaining" || payment_type === "full") {
      updateData.$set["payment_breakdowns.$[].status"] = "Paid";
      updateData.$set["payment_breakdowns.$[].paid_at"] = new Date();
      updateData.$set["vendor_segments.$[seg].paymentBreakdowns.$[b].status"] = "Paid";
      updateData.$set["vendor_segments.$[seg].paymentBreakdowns.$[b].paid_at"] = new Date();
      updateOptions.arrayFilters = [
        { "seg": { $exists: true } },
        { "b": { $exists: true } }
      ];
    } else if (payment_type) {
      updateData.$set["payment_breakdowns.$[elem].status"] = "Paid";
      updateData.$set["payment_breakdowns.$[elem].paid_at"] = new Date();
      updateData.$set["vendor_segments.$[seg].paymentBreakdowns.$[elem].status"] = "Paid";
      updateData.$set["vendor_segments.$[seg].paymentBreakdowns.$[elem].paid_at"] = new Date();
      updateOptions.arrayFilters = [
        { "elem.name": payment_type },
        { "seg": { $exists: true } }
      ];
    }

    const guardFilter = { event_id };
    if (knownPaymentIds.length > 0) {
      guardFilter["payment_method_details.cf_payment_id"] = { $nin: knownPaymentIds };
    }
    const updateResult = await Events.updateOne(guardFilter, updateData, updateOptions);
    applied = updateResult.modifiedCount === 1;
    if (!applied) log(`Event ${event_id} already has payment ${methodPaymentId}; not adding it again.`);

    // payment_status from the current total (safe to repeat)
    const afterUpdate = await Events.findOne({ event_id }).select("already_paid_amount final_amount").lean();
    const newTotalPaid = Number(afterUpdate?.already_paid_amount || 0);
    await Events.updateOne(
      { event_id },
      {
        $set: {
          payment_status: (newTotalPaid >= (afterUpdate?.final_amount || 0) || payment_type.toLowerCase().includes("late") || payment_type === "remaining")
            ? "fully_paid"
            : "advance_paid"
        }
      }
    );

    if (couponCode || breakdownDiscount || couponDiscount) {
      await Order.findOneAndUpdate(
        { order_id: internalOrderId },
        {
          $set: {
            "paymentDetails.customerPayable.couponCode": couponCode || existingEvent.payment_details?.customerPayable?.couponCode || null,
            "paymentDetails.customerPayable.couponDiscount": N(couponDiscount) || N(existingEvent.payment_details?.customerPayable?.couponDiscount || 0),
            "paymentDetails.customerPayable.breakdownDiscount": N(breakdownDiscount) || N(existingEvent.payment_details?.customerPayable?.breakdownDiscount || 0),
            "paymentDetails.customerPayable.discountAmount": N(couponDiscount) + N(breakdownDiscount) || N(existingEvent.payment_details?.customerPayable?.discountAmount || 0)
          }
        }
      );
    }

    // Also silently mark 0-amount Token as Paid unconditionally for Event
    await Events.updateMany(
      { event_id },
      {
        $set: {
          "payment_breakdowns.$[elem].status": "Paid",
          "payment_breakdowns.$[elem].paid_at": new Date()
        }
      },
      { arrayFilters: [{ "elem.name": { $regex: /token/i }, "elem.amount": { $in: [0, "0", null] } }] }
    );
    log(`Event ${event_id} updated. Total paid: ${newTotalPaid}`);
  } else {
    // ── CREATE new event (first payment for this quotation), with the pre-allocated event_id ──
    const now = new Date();
    const oneHourLater = new Date(now.getTime() + 60 * 60 * 1000);
    log(`No existing event found. Creating NEW event ${event_id} for Customer ID: ${finalCustomerId} | Order ID: ${internalOrderId}`);
    const markPaid = (b) => {
      const isMatching = payment_type === "full" || payment_type === "remaining" || (b.name && b.name === payment_type);
      const isZeroToken = (b.name && b.name.toLowerCase().includes("token") && Number(b.amount) === 0);
      if (isMatching || isZeroToken) {
        return { ...(b.toObject ? b.toObject() : b), status: "Paid" };
      }
      return b;
    };
    const preBooking = new Events({
      event_id: event_id,
      order_id: internalOrderId,
      customer_id: finalCustomerId,
      vendor_id: vendor_id,
      service_id: service_id,
      quotation_id: quotation_id,
      em_id: em_id,

      event_type: finalOrder?.event_type || "Pending",
      location_type: (finalOrder?.location_type || "outdoor").toUpperCase(),
      event_location: finalOrder?.event_location || "Pending location",
      event_start: now,
      event_end: oneHourLater,

      final_guest_count: Math.max(1, Number(finalOrder?.final_guest_count || 1)),
      final_amount: Math.max(0, Number(finalOrder?.final_amount || 0)),
      event_status: "booked",

      vendor_manager_name: "Not Assigned",
      customer_name: customerName,
      vendor_manager_contact_number: isValidINMobile(serviceDoc?.basic_details?.service_contact_number) ? serviceDoc?.basic_details?.service_contact_number : "",
      vendor_manager_contact_email: vendorDoc?.email || "",
      customer_contact_number: customerPhone,
      customer_contact_email: customerEmail,

      already_paid_amount: Number(order_amount),
      payment_status: isFinalPaymentType(payment_type) ? "fully_paid" : "advance_paid",
      payment_method: "online",

      payment_details: {
        customerPayable: {
          total: N(finalOrder?.paymentDetails?.customerPayable?.total),
          baseAmount: N(finalOrder?.paymentDetails?.customerPayable?.baseAmount),
          convenienceFee: N(finalOrder?.paymentDetails?.customerPayable?.convenienceFee),
          taxOnConvenience: N(finalOrder?.paymentDetails?.customerPayable?.taxOnConvenience),
          convenienceFeeBefore: N(finalOrder?.paymentDetails?.customerPayable?.convenienceFeeBefore),
          taxOnConvenienceBefore: N(finalOrder?.paymentDetails?.customerPayable?.taxOnConvenienceBefore),
          couponCode: couponCode || finalOrder?.paymentDetails?.customerPayable?.couponCode || null,
          couponDiscount: N(couponDiscount) || N(finalOrder?.paymentDetails?.customerPayable?.couponDiscount),
          breakdownDiscount: N(breakdownDiscount) || N(finalOrder?.paymentDetails?.customerPayable?.breakdownDiscount),
          discountAmount: N(couponDiscount) + N(breakdownDiscount) || N(finalOrder?.paymentDetails?.customerPayable?.discountAmount),
        },
        vendorReceivable: {
          total: N(finalOrder?.paymentDetails?.vendorReceivable?.total),
          baseAmount: N(finalOrder?.paymentDetails?.vendorReceivable?.baseAmount),
          commission: N(finalOrder?.paymentDetails?.vendorReceivable?.commission),
          taxOnCommission: N(finalOrder?.paymentDetails?.vendorReceivable?.taxOnCommission),
        },
      },

      final_order_items: [],
      // The method detail marks this payment as applied, so a resumed or repeated
      // report hits the guarded update above instead of adding the amount again.
      payment_method_details: [methodDetail],
      payment_breakdowns: (finalOrder?.paymentBreakdowns || []).map(markPaid),
      vendor_segments: (finalOrder?.vendor_segments || []).map(seg => ({
        ...seg,
        paymentBreakdowns: (seg.paymentBreakdowns || []).map(markPaid),
      })),
    });

    try {
      await preBooking.save();
      createdEvent = preBooking;
      applied = true;
      log(`Event ${event_id} successfully created.`);
    } catch (err) {
      if (err?.code !== 11000) throw err;
      log(`Event ${event_id} already exists; not creating it again.`);
    }

    // Link the new event back to the original order and sync coupon details (safe to repeat)
    const orderUpdates = { event_id: event_id };
    if (couponCode || breakdownDiscount || couponDiscount) {
      orderUpdates["paymentDetails.customerPayable.couponCode"] = couponCode || finalOrder?.paymentDetails?.customerPayable?.couponCode || null;
      orderUpdates["paymentDetails.customerPayable.couponDiscount"] = N(couponDiscount) || N(finalOrder?.paymentDetails?.customerPayable?.couponDiscount);
      orderUpdates["paymentDetails.customerPayable.breakdownDiscount"] = N(breakdownDiscount) || N(finalOrder?.paymentDetails?.customerPayable?.breakdownDiscount);
      orderUpdates["paymentDetails.customerPayable.discountAmount"] = N(couponDiscount) + N(breakdownDiscount) || N(finalOrder?.paymentDetails?.customerPayable?.discountAmount);
    }
    await Order.findOneAndUpdate({ order_id: internalOrderId }, { $set: orderUpdates });
  }

  // ── 8. Side effects, only when this run applied the payment to the event ──
  if (applied) {
    await runSideEffects({
      TAG, log, io, payment, order_id, order_amount, payment_type, orderPaymentStatus,
      quotation_id, internalOrderId, vendor_id, em_id, service_id, chat_id, event_id,
      finalOrder, finalCustomerId, customerName, customerEmail, customerPhone, customerDoc,
      vendorDoc, serviceDoc, vendorName, vendorSegments, existingEvent, createdEvent,
      couponCode, couponDiscount, serviceData,
    });
  } else {
    log(`Payment ${order_id} was already applied to event ${event_id}; skipping notifications and invoices.`);
  }

  // ── 9. Done ──
  if (tracksClaim) {
    await Transaction.updateOne(
      { transfer_id: pgTransferId },
      { $set: { status: "SUCCESS", pgStatus: payment.order_status, event_id, updated_on: new Date() } }
    );
  }

  const updatedEvent = await Events.findOne({ event_id }).lean();
  log(`Recorded payment ${order_id} for order ${internalOrderId}, event ${event_id}`);
  return { outcome: "recorded", event_id, updated_event: updatedEvent };
}

/** Chat messages, socket emits, notifications, FCM, Slack and SQS invoices. Errors are logged, not thrown. */
async function runSideEffects(ctx) {
  const {
    TAG, log, io, payment, order_id, order_amount, payment_type, orderPaymentStatus,
    quotation_id, internalOrderId, vendor_id, em_id, service_id, chat_id, event_id,
    finalOrder, finalCustomerId, customerName, customerEmail, customerPhone, customerDoc,
    vendorDoc, serviceDoc, vendorName, vendorSegments, existingEvent, createdEvent,
    couponCode, couponDiscount, serviceData,
  } = ctx;

  // Payment-success system message in the customer/admin chat
  try {
    const chat = await Chat.findOne({
      $or: [{ chat_id: chat_id }, { chat_id: quotation_id }, { quotation_id: quotation_id }],
    });
    const finalChatId = chat_id || chat?.chat_id || quotation_id;
    const chatType = chat ? chat.chat_type : (finalCustomerId?.startsWith("ANON") ? "anon_customer-admin" : "customer-admin");

    const savedMsg = await Message.create({
      chat_id: finalChatId,
      chat_type: chatType,
      sender: "admin",
      sender_id: "SYSTEM",
      message_type: "system",
      message_content: `✅ Payment of ₹${order_amount} received successfully for Order ID: ${internalOrderId}. Status: PAID`,
      message_sent_at: new Date(),
      card_data: {
        type: "payment_success",
        status: "PAID",
        order_id: internalOrderId,
        amount: order_amount,
      },
    });

    await Chat.updateOne(
      { chat_id: finalChatId },
      { $set: { last_message_updated_at: new Date(), chat_updated_at: new Date() } }
    );

    if (io) {
      const uniqueRooms = [...new Set([
        `${finalChatId}-${chatType}`,
        `${finalChatId}-customer-admin`,
        `${finalChatId}-anon_customer-admin`,
      ])];
      uniqueRooms.forEach(roomId => {
        io.to(roomId).emit("new_message", savedMsg);
        io.to(roomId).emit("order_status_updated", {
          anon_order_id: quotation_id || internalOrderId,
          new_status: orderPaymentStatus,
        });
      });
    }
  } catch (ioErr) {
    console.error(`${TAG} Error sending success chat message:`, ioErr);
  }

  let paymentModeLog;
  if (payment_type === "full") paymentModeLog = "Full Payment";
  else if (payment_type === "remaining") paymentModeLog = "Remaining Payment";
  else paymentModeLog = `${payment_type} Payment`;

  const customerMessage = `${paymentModeLog} of ₹${order_amount} done successfully to ${vendorName} for Order ID: ${internalOrderId}`;
  const vendorMessage = `${paymentModeLog} of ₹${order_amount} received successfully from ${customerName} for Order ID: ${internalOrderId}`;
  const adminMessage = `${paymentModeLog} of ₹${order_amount} is done by ${customerName} to ${vendorName} for Order ID: ${internalOrderId}`;

  // Payment card message to the customer chat room
  try {
    const chat = await Chat.findOne({ chat_id: quotation_id });
    const chatType = chat?.chat_type || (finalCustomerId?.startsWith("ANON") ? "anon_customer-admin" : "customer-admin");
    const savedMsg = await Message.create({
      chat_id: quotation_id,
      chat_type: chatType,
      sender: "admin",
      sender_id: "SYSTEM",
      message_type: "system",
      message_content: customerMessage,
      message_sent_at: new Date(),
      card_data: {
        type: "payment_success",
        amount: order_amount,
        order_id: internalOrderId,
        vendor_name: vendorName,
        payment_type: payment_type
      }
    });
    if (io) {
      io.to(quotation_id).emit("new_message", savedMsg);
      if (vendor_id) io.to(vendor_id).emit("new_message", savedMsg);
    }
  } catch (msgErr) {
    console.error(`${TAG} Failed to send payment notification to chat:`, msgErr.message);
  }

  try {
    await adminNotification.create({
      order_id: internalOrderId,
      em_id: em_id,
      chat_id: quotation_id,
      message: adminMessage,
      notification_type: 'checkout_message',
      read: false,
    });
    await vendorNotification.create({
      order_id: internalOrderId,
      vendor_id,
      service_id: service_id,
      chat_id: "",
      message: vendorMessage,
      notification_type: 'checkout_message',
      read: false,
    });
    await customerNotification.create({
      customer_id: finalCustomerId,
      order_id: internalOrderId,
      chat_id: quotation_id || "",
      message: customerMessage,
      notification_type: 'checkout_message',
      checkout_url: "/customerbooking",
      read: false,
    });
  } catch { }

  sendFCMNotificationToEm({
    emId: em_id,
    priority: "high",
    notification: { title: "Payment Received", body: adminMessage },
    data: {
      type: "payment",
      order_id: internalOrderId,
      quotation_id: quotation_id,
      chat_id: quotation_id,
      em_id: em_id,
      message: adminMessage
    }
  }).then(result => {
    log(`FCM notifications sent to em ${em_id} for payment ${order_id} ${JSON.stringify(result)}`);
  }).catch(error => {
    console.error("Failed to send FCM notification for payment:", error);
  });

  sendFCMNotificationToVendor({
    vendorId: vendor_id,
    priority: "high",
    notification: { title: "Payment Received", body: vendorMessage },
    data: {
      type: "payment",
      order_id: internalOrderId,
      quotation_id: quotation_id,
      chat_id: quotation_id,
      service_id: service_id,
      vendor_id: vendor_id,
      message: vendorMessage
    }
  }).then(result => {
    log(`FCM notifications sent to vendor ${vendor_id} for payment ${order_id} ${JSON.stringify(result)}`);
  }).catch(error => {
    console.error("Failed to send FCM notification for payment:", error);
  });

  // Slack notification for a new booking
  if (createdEvent && process.env.IS_DEV !== 'true') {
    try {
      const { sendSlackBookingMessage } = await import("../utils/slackNotifier.js");
      sendSlackBookingMessage({
        bookingid: event_id,
        customer: customerName,
        vendorId: vendor_id,
        serviceName: service_id,
        guest: createdEvent.final_guest_count || 0,
        startDate: new Date(createdEvent.event_start).toLocaleDateString('en-IN', {
          year: 'numeric',
          month: 'long',
          day: 'numeric',
        }),
      });
    } catch (slackErr) {
      console.error(`${TAG} Slack notification failed:`, slackErr.message);
    }
  }

  // ── SQS invoice ──
  const paymentMethod = payment?.order_meta?.payment_methods ? payment.order_meta.payment_methods : "Online";
  const couponCodeParam =
    (typeof couponCode === "string" && couponCode.trim()) ||
    finalOrder?.paymentDetails?.couponCode ||
    null;
  const discountAbs =
    typeof couponDiscount === "number"
      ? Number(couponDiscount)
      : Number(finalOrder?.paymentDetails?.customerPayable?.discountAmount || finalOrder?.paymentDetails?.discount || 0);

  const cp = finalOrder?.paymentDetails?.customerPayable || {};
  const vr = finalOrder?.paymentDetails?.vendorReceivable || {};
  const totalCustomerPayable = N(cp.total);
  const convenienceFee = N(cp.convenienceFee);
  const taxOnConvenience = N(cp.taxOnConvenience);
  const commissionFee = N(vr.commission) + N(vr.taxOnCommission);

  const contents = Array.isArray(finalOrder?.final_order_items) ? finalOrder.final_order_items : [];
  const items = contents.map((c, idx) => ({
    name: c.name_of_service || `Item ${idx + 1}`,
    type: finalOrder?.event_type || "-",
    amount: String(Number(N(c.total_amount).toFixed(2))),
    vendor_id: c.vendor_id || null,
    service_id: c.service_id || null,
    vendor_name: c.vendor_name || null,
  }));

  const discountForInvoice = Math.max(0, Number(discountAbs.toFixed(2)));
  const finalAmount = Math.max(0, totalCustomerPayable - discountForInvoice);

  const safeAlreadyPaid = existingEvent ? Number(existingEvent.already_paid_amount || 0) : 0;
  const paidAmount =
    payment_type === "advance"
      ? N(order_amount)
      : payment_type === "full"
        ? finalAmount
        : payment_type === "remaining"
          ? Math.max(0, N(totalCustomerPayable) - safeAlreadyPaid)
          : N(order_amount);

  const formatDateTimeForDisplay = (dateInput) => {
    if (!dateInput) return { date: "-", time: "-" };
    const d = new Date(dateInput);
    if (isNaN(+d)) return { date: "-", time: "-" };
    const day = d.getDate();
    const suffix = (() => {
      if (day > 3 && day < 21) return "th";
      switch (day % 10) {
        case 1: return "st";
        case 2: return "nd";
        case 3: return "rd";
        default: return "th";
      }
    })();
    const month = d.toLocaleString("en-US", { month: "short", timeZone: "Asia/Kolkata" });
    const dateStr = `${day}${suffix} ${month} ${d.getFullYear()}`;
    const timeStr = d.toLocaleTimeString("en-IN", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
      timeZone: "Asia/Kolkata",
    });
    return { date: dateStr, time: timeStr };
  };
  const { date, time } = formatDateTimeForDisplay(finalOrder.event_start);
  let customerLink = `https://v1.eventory.in/customerbooking/${event_id}`;
  let vendorLink = "https://v1.eventory.in/dashboard?q=Manage%20Bookings";
  if (process.env.IS_LOCAL === "true") {
    customerLink = `http://localhost:3000/customerbooking/${event_id}`;
    vendorLink = "http://localhost:3000/dashboard?q=Manage%20Bookings";
  }

  const customerPayload = {
    id: finalCustomerId,
    name: customerName,
    email: customerEmail,
    mobile: customerPhone,
    address: customerDoc?.customer_address || finalOrder?.event_location || finalOrder?.location || "",
    pincode: customerDoc?.pincode || "",
  };

  const vendorPayload = {
    id: vendorDoc?.vendor_id,
    mobile: vendorDoc?.vendor_mobile,
    businessDetails: {
      businessName: serviceDoc?.business_details?.business_registration_name || "",
      businessAddress: serviceDoc?.business_details?.business_address || "",
      pinCode: serviceDoc?.business_details?.pincode || "",
      panNo: serviceDoc?.business_details?.pan || "",
      gstin: serviceDoc?.business_details?.gst || "",
    },
  };

  const paymentDetailsMsg = {
    paymentType: payment_type,
    paidAmount: String(Number(paidAmount.toFixed(2))),
    method: paymentMethod,
    items,
    finalAmount,
    amount: String(Number(totalCustomerPayable.toFixed(2))),
    discount: String(Number(discountForInvoice.toFixed(2))),
    advanceAmount: "0",
    alreadyPaidAmount: existingEvent
      ? String(Number((Number(existingEvent.already_paid_amount || 0) + Number(order_amount)).toFixed(2)))
      : String(Number(order_amount)),
    convinienceFee: String(Number((convenienceFee + taxOnConvenience).toFixed(2))),
    commissionFee: String(Number(commissionFee.toFixed(2))),
    couponCode: couponCodeParam,
    customerPayable: {
      total: N(cp.total || 0),
      baseAmount: N(cp.baseAmount || 0),
      convenienceFee: N(cp.convenienceFee || 0),
      taxOnConvenience: N(cp.taxOnConvenience || 0),
      discount: discountForInvoice,
    },
    vendorReceivable: {
      total: N(vr.total || 0),
      baseAmount: N(vr.baseAmount || 0),
      commission: N(vr.commission || 0),
      taxOnCommission: N(vr.taxOnCommission || 0),
    },
    invoiceNumber: order_id,
    date,
    time,
    venue: finalOrder.event_location,
    customerLink,
    vendorLink,
    event_id: event_id,
    transaction_id: order_id,
    serviceData: serviceData,
  };

  const sqsMessage = {
    type: "bookingPayment",
    customer: customerPayload,
    vendor: vendorPayload,
    vendor_segments: vendorSegments.map(seg => ({
      vendor_id: seg.vendor_id,
      service_id: seg.service_id,
      vendor_name: seg.vendor_name,
      paymentDetails: seg.paymentDetails,
      paymentBreakdowns: seg.paymentBreakdowns,
      serviceData: seg.serviceData || {}
    })),
    paymentDetails: paymentDetailsMsg,
  };

  try {
    await sqs.send(new SendMessageCommand({
      QueueUrl: invoiceQueueUrl(),
      MessageBody: JSON.stringify(sqsMessage),
    }));
    log(`SQS invoice message sent.`);
  } catch (sqsErr) {
    console.error(`${TAG} Failed to send SQS message:`, sqsErr.message);
  }

  // Consolidated invoice once every breakdown is paid
  try {
    const updatedEvent = await Events.findOne({ event_id }).lean();
    const allBreakdownsPaid = updatedEvent?.payment_breakdowns?.length > 0 &&
      updatedEvent.payment_breakdowns.every(b => b.status === "Paid" || Number(b.amount || 0) === 0);

    if (allBreakdownsPaid) {
      log(`All breakdowns paid for ${event_id}. Sending consolidated invoice SQS.`);
      await sqs.send(new SendMessageCommand({
        QueueUrl: invoiceQueueUrl(),
        MessageBody: JSON.stringify({
          ...sqsMessage,
          paymentDetails: {
            ...paymentDetailsMsg,
            paymentType: "Consolidated",
            paidAmount: String(Number(finalAmount.toFixed(2))),
            alreadyPaidAmount: String(Number(finalAmount.toFixed(2))),
          },
        }),
      }));
    }
  } catch (consolidatedErr) {
    console.error(`${TAG} Failed to send consolidated invoice SQS:`, consolidatedErr.message);
  }
}
