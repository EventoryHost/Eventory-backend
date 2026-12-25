import { Cashfree, CFEnvironment } from "cashfree-pg";

import generateInvoice from "../utils/generateInvoice.js";
import dotenv from "dotenv";
import { Vendor } from "../models/vendor.js";
import Order from "../models/orders.js";
import { Transaction } from "../models/transactions.js";
import Quotation from "../models/quotations.js";
import { sendEmailInvoice } from "./sesController.js";
import { sendFCMNotificationToVendor, sendFCMNotificationToEm } from "../utils/firebaseNotificationUtils.js";
import generateUniqueId, { generatePaymentId, generateSignature } from "../utils/generateId.js";
import { buildPayoutsHeaders, getPayoutsBaseUrl } from "../utils/cashfreePayoutsHelper.js";
import { sqs } from "../config/awsConfig.js";
import { SendMessageCommand } from "@aws-sdk/client-sqs";
import adminNotification from "../models/emNotifications.js";
import customerNotification from "../models/customerNotifications.js";
import vendorNotification from "../models/vendorNotifications.js";
import { Caterer } from "../models/caterer.js";
import { Decorator } from "../models/decorator.js";
import Photographer from "../models/photographerVideographer.js";
import VenueProvider from "../models/venueProvider.js";
import MakeupArtist from "../models/makeupArtist.js";
import DjArtist from "../models/djArtist.js";
import AnonymousUser from "../models/anonymousUser.js";
import { recordCustomerPayment, resolveFinalOrder } from "../services/paymentRecorder.js";


dotenv.config();

import { sendInvoiceToWhatsApp } from "./waController.js";
import axios from "axios";
import { Customer } from "../models/customer.js";
import { Events } from "../models/events.js";
import Message from "../models/message2.js";
import Chat from "../models/chats.js";

const isValidINMobile = (s) => typeof s === "string" && /^[6-9]\d{9}$/.test(s);

const clientId = process.env.CASHFREE_CLIENT_ID_PG;
const clientSecret = process.env.CASHFREE_CLIENT_SECRET_PG;

const cashfree = process.env.IS_DEV === "true" ? new Cashfree(CFEnvironment.SANDBOX, `${clientId}`, `${clientSecret}`) :
  new Cashfree(CFEnvironment.PRODUCTION, `${clientId}`, `${clientSecret}`);

// Non-onboarded vendor constants (environment-aware)
const NON_ONBOARDED_VENDOR_ID = process.env.IS_DEV === "true" ? "VEN04012026001126960" : "VEN05012026111140552";
const NON_ONBOARDED_SERVICE_ID = process.env.IS_DEV === "true" ? "CAT04012026002741768" : "VNP05012026115907886";

const createOrder = async (req, res) => {

  var { amount, currency, customer_details } = req.body;
  amount = parseFloat(amount);
  currency = currency || "INR";

  try {
    const { vendor_id, service_id, chat_id, order_id: internal_order_id, payment_type, event_id } = req.body;

    // BLOCKING: Check for vendor bank details before order creation
    const serviceIdsToCheck = [];
    if (req.body.vendor_segments && Array.isArray(req.body.vendor_segments)) {
      for (const seg of req.body.vendor_segments) {
        if (seg.service_id) {
          serviceIdsToCheck.push({
            service_id: seg.service_id,
            vendor_id: seg.vendor_id,
            vendor_name: seg.vendor_name || "Unknown"
          });
        }
      }
    } else if (service_id) {
      serviceIdsToCheck.push({ service_id, vendor_id, vendor_name: "Vendor" });
    }

    const missingBankSegments = [];
    for (const item of serviceIdsToCheck) {
      const { service_id: sid } = item;
      const prefix = sid.substring(0, 4).toUpperCase();
      let serviceModel = null;
      if (prefix.startsWith("CAT")) serviceModel = Caterer;
      else if (prefix.startsWith("DECO")) serviceModel = Decorator;
      else if (prefix.startsWith("VNP")) serviceModel = VenueProvider;
      else if (prefix.startsWith("PAV")) serviceModel = Photographer;
      else if (prefix.startsWith("MKA")) serviceModel = MakeupArtist;
      else if (prefix.startsWith("DJS")) serviceModel = DjArtist;

      // Do not skip bank details check for non-onboarded vendor, the generic IDs will be checked
      if (serviceModel) {
        const serviceDoc = await serviceModel.findOne({ service_id: sid });
        const bankDetailsValid = !!(serviceDoc?.bank_details && (serviceDoc.bank_details.account_number || serviceDoc.bank_details.upi_id));
        if (!bankDetailsValid) {
          missingBankSegments.push(item);
        }
      }
    }

    if (missingBankSegments.length > 0) {
      console.warn(`[createOrder] 🛑 Blocking order creation. Bank details missing for: ${missingBankSegments.map(s => s.service_id).join(", ")}`);

      // Notify EM
      try {
        let em_id = "ADMIN"; // Fallback
        let final_chat_id = chat_id;
        let final_order_id = internal_order_id;

        // Try to find the order to get em_id and chat_id (quotation_id)
        if (internal_order_id) {
          const orderDoc = await Order.findOne({ order_id: internal_order_id });
          if (orderDoc) {
            em_id = orderDoc.em_id || em_id;
            final_chat_id = final_chat_id || orderDoc.quotation_id;
          }
        } else if (chat_id) {
          const orderDoc = await Order.findOne({ quotation_id: chat_id });
          if (orderDoc) {
            em_id = orderDoc.em_id || em_id;
            final_order_id = final_order_id || orderDoc.order_id;
          }
        }

        if (em_id && final_chat_id) {
          const missingDetails = missingBankSegments.map(s => `${s.vendor_name} (${s.service_id})`).join(", ");
          await adminNotification.create({
            em_id: em_id,
            chat_id: final_chat_id,
            order_id: final_order_id,
            message: `⚠️ Payment Blocked: Bank details missing for services: ${missingDetails}. Please add them immediately to allow customer payment.`,
            notification_type: 'checkout_message',
            timestamp: new Date().toISOString()
          });
          console.log(`[createOrder] EM Notification created for EM: ${em_id}`);
        }
      } catch (notiErr) {
        console.error("❌ [createOrder] Error creating EM notification:", notiErr);
      }

      return res.status(400).json({
        error: `Vendor bank details missing for: ${missingBankSegments.map(s => s.service_id).join(", ")}. Payment cannot be processed.`,
        code: "MISSING_BANK_DETAILS",
        missing_segments: missingBankSegments
      });
    }

    // Tags let the success webhook record the payment without the browser:
    // which order (final_order_id), which milestone (payment_type) and which event.
    let resolvedOrder = null;
    try {
      resolvedOrder = await resolveFinalOrder(internal_order_id);
    } catch (resolveErr) {
      console.error("[createOrder] Could not resolve final order for tags:", resolveErr.message);
    }
    const tagValue = (v) => {
      if (v === undefined || v === null) return null;
      const s = String(v).trim();
      return s && s !== "MISSING" ? s.slice(0, 255) : null;
    };
    const order_tags = { internal_order_id: tagValue(internal_order_id) || "MISSING" };
    const extraTags = {
      final_order_id: tagValue(resolvedOrder?.order_id),
      payment_type: tagValue(payment_type),
      event_id: tagValue(event_id) || tagValue(resolvedOrder?.event_id),
    };
    for (const [key, value] of Object.entries(extraTags)) {
      if (value) order_tags[key] = value;
    }

    const request = {
      order_id: generatePaymentId(),
      order_amount: amount,
      order_currency: currency,
      customer_details: {
        customer_id: customer_details.id,
        customer_phone: customer_details.phone,
      },
      order_tags,
      order_meta: {
        notify_url: `https://${process.env.URL || 'api.eventory.in'}/api/payment/webhook`
      }
    };

    const response = await cashfree.PGCreateOrder(request);

    return res.json(response.data);
  } catch (error) {
    console.error("❌ [createOrder] Cashfree order creation error:", error);
    if (error.response && error.response.data) {
      return res.status(400).json({ error: error.response.data.message });
    }
    return res.status(500).json({ error: "Failed to create order" });
  }
};

export const verifyPayment = async (req, res) => {
  const { order_id, ven_id, discount, couponCode, serviceData } = req.body;

  try {
    const response = await cashfree.PGFetchOrder(order_id);

    if (!response.data || response.data.length === 0) {
      return res.status(400).json({ error: "Payment not found" });
    }

    const payment = response.data;

    if (payment.order_status !== "PAID") {
      return res.status(400).json({ error: "Payment not successful" });
    }

    const formattedDetails = {
      invoiceNumber: payment.order_id,
      invoiceDate: new Date().toLocaleDateString(),
      amount: payment.order_amount,
      method:
        payment.order_meta.payment_methods !== null
          ? payment.order_meta.payment_methods
          : "UPI CC",
      discount: discount || 0,
      couponCode: couponCode || null,
      id: ven_id,
      serviceData: serviceData || null, // NEW
    };

    const vendor = await Vendor.findOne({ vendor_id: ven_id });

    try {
      const pg_transfer_id = generateUniqueId("TRN_PG");
      await Transaction.create({
        quotation_id: "VENDOR_ONBOARDING",
        internalOrderId: order_id,
        vendor_id: ven_id,
        customer_id: ven_id,
        service_id: serviceData?.service_id || "ONBOARDING",
        pgOrderId: order_id,
        pgStatus: payment.order_status,
        transfer_id: pg_transfer_id,
        status: "SUCCESS",
        transfer_amount: payment.order_amount,
        transfer_mode: "PG_IN",
        payment_type: "vendor_onboarding",
      });
      console.log(`[VerifyVendorPayment] ✅ Successfully recorded PG_IN transaction for ${order_id}`);
    } catch (txnErr) {
      console.error(`[VerifyVendorPayment] ❌ Failed to record PG_IN transaction:`, txnErr);
    }

    const sqsMessage = {
      type: "vendorOnboarded",
      customer: vendor,
      paymentDetails: formattedDetails,
    };

    await sqs.send(
      new SendMessageCommand({
        QueueUrl: process.env.INVOICE_QUEUE_URL || (process.env.IS_DEV === "true"
          ? "https://sqs.ap-south-1.amazonaws.com/637423195802/invoice-test-queue"
          : "https://sqs.ap-south-1.amazonaws.com/637423195802/invoice-queue"),
        MessageBody: JSON.stringify(sqsMessage),
      }),
    );

    return res.status(200).json({ message: "Payment verified" });
  } catch (error) {
    console.log(error.message);
    return res.status(500).json({ error: error.message });
  }
};

async function sendInvoice(req, res) {
  try {
    const { ven_id, amount, discount, couponCode, serviceData } = req.body;
    const payment_id = generatePaymentId();

    const formattedDetails = {
      invoiceNumber: payment_id,
      invoiceDate: new Date().toLocaleDateString(),
      amount: amount,
      discount: discount,
      couponCode: couponCode || null,
      method: "None",
      id: ven_id,
      serviceData: serviceData || null, // NEW
    };

    const vendor = await Vendor.findOne({ vendor_id: ven_id });
    const sqsMessage = {
      type: "vendorOnboarded",
      customer: vendor,
      paymentDetails: formattedDetails,
    };

    await sqs.send(
      new SendMessageCommand({
        QueueUrl: process.env.INVOICE_QUEUE_URL || (process.env.IS_DEV === "true"
          ? "https://sqs.ap-south-1.amazonaws.com/637423195802/invoice-test-queue"
          : "https://sqs.ap-south-1.amazonaws.com/637423195802/invoice-queue"),
        MessageBody: JSON.stringify(sqsMessage),
      }),
    );

    return res.json({ message: "Invoice sent" });
  } catch (error) {
    return res.status(400).json({ error: "Error sending invoice" });
  }
}

// Webhook handler for Cashfree payment notifications
const handleWebhook = async (req, res) => {
  try {
    const { type, data } = req.body;

    // Verify webhook signature for security
    const timestamp = req.headers['x-webhook-timestamp'];
    const signature = req.headers['x-webhook-signature'];

    if (!timestamp || !signature) {
      return res.status(400).json({ error: "Missing webhook headers" });
    }

    // Verify webhook signature manually
    const crypto = await import("crypto");
    const secret = process.env.CASHFREE_CLIENT_SECRET_PG;
    const dataToHash = timestamp + req.rawBody;
    const expectedSignature = crypto
      .createHmac("sha256", secret)
      .update(dataToHash)
      .digest("base64");

    if (signature !== expectedSignature) {
      console.error("Invalid webhook signature.");
      return res.status(400).json({ error: "Invalid webhook signature" });
    }

    // Process different webhook events
    switch (type) {
      case 'PAYMENT_SUCCESS_WEBHOOK':
        await handlePaymentSuccess(data, req.io || null);
        break;
      case 'PAYMENT_FAILED_WEBHOOK':
        await handlePaymentFailed(data);
        break;
      case 'PAYMENT_USER_DROPPED_WEBHOOK':
        await handlePaymentDropped(data);
        break;
      default:
        console.log(`Unhandled webhook type: ${type}`);
    }

    res.status(200).json({ message: "Webhook processed successfully" });
  } catch (error) {
    console.error("Webhook processing error:", error);
    res.status(500).json({ error: "Failed to process webhook" });
  }
};

// Records the payment server-side, the same way verify-customer-payment does.
// Throws on unexpected errors so the webhook returns 500 and Cashfree retries.
const handlePaymentSuccess = async (data, io = null) => {
  const cfOrderId = data?.order?.order_id;
  const paymentStatus = data?.payment?.payment_status;
  console.log(`[handlePaymentSuccess] cf order ${cfOrderId}, payment status ${paymentStatus}`);

  if (!cfOrderId || paymentStatus !== "SUCCESS") {
    console.log(`[handlePaymentSuccess] Ignoring webhook for ${cfOrderId}: payment status ${paymentStatus}`);
    return;
  }

  // Re-fetch from Cashfree: the order must really be PAID, and its tags/amount are authoritative.
  const response = await cashfree.PGFetchOrder(cfOrderId);
  const cfOrder = response?.data;
  if (!cfOrder || cfOrder.order_status !== "PAID") {
    throw new Error(`[handlePaymentSuccess] Cashfree order ${cfOrderId} is ${cfOrder?.order_status || "not found"}, not PAID`);
  }

  const tags = { ...(data?.order?.order_tags || {}), ...(cfOrder.order_tags || {}) };
  if (!tags.payment_type) {
    // Created before payment_type was tagged: the milestone can't be safely guessed.
    console.warn(`[Reconcile] legacy order: cf order ${cfOrderId} (internal_order_id ${tags.internal_order_id}, amount ${cfOrder.order_amount}) has no payment_type tag. Not recorded; reconcile manually if verify did not record it.`);
    return;
  }

  const internalRef = tags.internal_order_id && tags.internal_order_id !== "MISSING" ? tags.internal_order_id : null;
  const orderRef = tags.final_order_id || internalRef || tags.event_id;

  const result = await recordCustomerPayment({
    source: "webhook",
    cfOrderId,
    cfOrder,
    orderRef,
    amount: Number(cfOrder.order_amount),
    paymentType: tags.payment_type,
    // No customerId: Cashfree's customer_details.customer_id holds the quotation/order ID the
    // browser sent, not a customer ID. The recorder uses the order's customer_id.
    io,
  });

  if (result.outcome === "order_not_found") {
    // A Cashfree retry won't help here.
    console.error(`[Reconcile] order not found: cf order ${cfOrderId} paid ₹${cfOrder.order_amount} for ref ${orderRef} (${tags.payment_type}).`);
    return;
  }
  console.log(`[handlePaymentSuccess] cf order ${cfOrderId}: ${result.outcome} (event ${result.event_id})`);
};

const hasPaidBreakdown = (order) => {
  const isPaid = (b) => b?.status === "Paid";
  if ((order?.paymentBreakdowns || []).some(isPaid)) return true;
  return (order?.vendor_segments || []).some(seg => (seg?.paymentBreakdowns || []).some(isPaid));
};

const handlePaymentFailed = async (data) => {
  try {
    const tags = data?.order?.order_tags || {};
    const internalRef = tags.internal_order_id && tags.internal_order_id !== "MISSING" ? tags.internal_order_id : null;
    const orderRef = tags.final_order_id || internalRef;
    console.log(`[handlePaymentFailed] cf order ${data?.order?.order_id}, ref ${orderRef}`);
    if (!orderRef) return;

    const order = await resolveFinalOrder(orderRef);
    if (!order) return;

    // A failed attempt at a later milestone must not hide milestones already paid.
    if (hasPaidBreakdown(order)) {
      console.log(`[handlePaymentFailed] Order ${order.order_id} already has paid milestones; leaving paymentStatus unchanged.`);
      return;
    }

    await Order.updateOne(
      { order_id: order.order_id },
      { $set: { "paymentDetails.paymentStatus": "Failed" } }
    );
  } catch (error) {
    console.error("Error handling payment failure:", error);
  }
};

const handlePaymentDropped = async (data) => {
  try {
    console.log("Payment dropped:", data);
    const internalOrderId = data?.order?.order_tags?.internal_order_id;
    
    if (internalOrderId && internalOrderId !== "MISSING") {
      console.log(`[handlePaymentDropped] Processing dropped payment for order: ${internalOrderId}`);
    }
  } catch (error) {
    console.error("Error handling payment dropped:", error);
  }
};

// Get payment session for frontend integration
const getPaymentSession = async (req, res) => {
  try {
    const { order_id } = req.params;

    const response = await Cashfree.PGOrderFetchPaymentLinks("2023-08-01", order_id);

    if (response.data) {
      return res.json({
        payment_session_id: response.data.payment_session_id,
        payment_link: response.data.payment_link
      });
    }

    return res.status(404).json({ error: "Order not found" });
  } catch (error) {
    console.error("Error fetching payment session:", error);
    return res.status(500).json({ error: "Failed to fetch payment session" });
  }
};



// Cashfree order statuses that will never become PAID. Anything else non-PAID (e.g. ACTIVE)
// may still succeed, so verify answers "pending" and the success webhook records it later.
const TERMINAL_UNPAID_STATUSES = new Set(["EXPIRED", "TERMINATED", "TERMINATION_REQUESTED"]);

const verifyCustomerPayment = async (req, res) => {
  try {
    const {
      order_id,
      internal_order_id,
      order_amount,
      payment_type,
      selected_breakdowns,
      couponCode,
      couponDiscount,
      breakdownDiscount,
      service_id,
      serviceData,
      customer_id,
      chat_id,
    } = req.body;
    let payment = { order_status: "PAID" };
    if (order_amount > 0) {
      const response = await cashfree.PGFetchOrder(order_id);
      if (!response.data || response.data.length === 0) {
        return res.status(400).json({ error: "Payment not found" });
      }

      payment = response.data;
      if (payment.order_status !== "PAID") {
        if (!TERMINAL_UNPAID_STATUSES.has(payment.order_status)) {
          // Not failed yet: Cashfree hasn't marked it PAID. The success webhook will record it.
          console.log(`[VerifyPayment] Payment ${order_id} is ${payment.order_status}. Responding PENDING.`);
          return res.status(202).json({ status: "PENDING", order_status: payment.order_status, cf_order_id: order_id });
        }

        console.warn(`[VerifyPayment] Payment status for ${order_id} is ${payment.order_status}. Notifying chat.`);

        try {
          if (req.io) {
            const finalOrder = await resolveFinalOrder(internal_order_id);
            const order_quotation_id = finalOrder ? finalOrder.quotation_id : (internal_order_id);
            const chat = await Chat.findOne({
              $or: [{ chat_id: chat_id }, { chat_id: order_quotation_id }, { quotation_id: order_quotation_id }],
            });
            const finalChatId = chat_id || chat?.chat_id || order_quotation_id;
            const chatType = chat ? chat.chat_type : (customer_id?.startsWith("ANON") ? "anon_customer-admin" : "customer-admin");

            const failMsg = {
              chat_id: finalChatId,
              chat_type: chatType,
              sender: "admin",
              sender_id: "SYSTEM",
              message_type: "system",
              message_content: `❌ Payment of ₹${order_amount} failed for Order ID: ${internal_order_id}. Status: ${payment.order_status}`,
              message_sent_at: new Date(),
              card_data: {
                type: "payment_failure",
                status: payment.order_status,
                order_id: internal_order_id,
              },
            };
            const savedMsg = await Message.create(failMsg);

            // "Dual-Cast" Strategy
            const rooms = [
              `${finalChatId}-${chatType}`,
              `${finalChatId}-customer-admin`,
              `${finalChatId}-anon_customer-admin`,
            ];
            const uniqueRooms = [...new Set(rooms)];

            console.log(`[VerifyPayment] Emitting FAILURE to rooms: ${uniqueRooms.join(', ')}`);
            uniqueRooms.forEach(roomId => {
              req.io.to(roomId).emit("new_message", savedMsg);
            });
          }
        } catch (err) {
          console.error("❌ Failed to send failure notification to chat:", err.message);
        }

        return res.status(400).json({ error: "Payment not successful", status: payment.order_status });
      }
    } else {
      console.log(`[VerifyPayment] Zero amount payment detected for order ${internal_order_id}. Skipping Cashfree check.`);
      payment = {
        order_status: "PAID",
        order_tags: { internal_order_id: internal_order_id || "MISSING" }
      };
    }

    // Work out which order the payment belongs to
    let effective_internal_order_id = internal_order_id;
    if (!effective_internal_order_id || effective_internal_order_id === order_id) {
      const tags = payment.order_tags || {};
      const tagRef = tags.final_order_id || (tags.internal_order_id !== "MISSING" ? tags.internal_order_id : null);
      if (tagRef) {
        effective_internal_order_id = tagRef;
        console.log(`[VerifyPayment] Recovered order reference from order_tags: ${effective_internal_order_id}`);
      }
    }

    // Amount actually paid: Cashfree's order amount when there is one
    const paidAmount = order_amount > 0 ? Number(payment.order_amount ?? order_amount) : 0;

    const result = await recordCustomerPayment({
      source: "verify",
      cfOrderId: order_id,
      cfOrder: payment,
      orderRef: effective_internal_order_id,
      amount: paidAmount,
      paymentType: payment_type,
      selectedBreakdowns: selected_breakdowns,
      extras: { couponCode, couponDiscount, breakdownDiscount },
      serviceId: service_id,
      serviceData,
      customerId: customer_id,
      chatId: chat_id,
      io: req.io || null,
    });

    if (result.outcome === "order_not_found") {
      console.error(`[VerifyPayment] ⚠️ Final order not found for internal_order_id: ${effective_internal_order_id}. BUT payment is PAID. Returning SUCCESS to frontend for recovery.`);
      return res.status(200).json({
        message: "Payment verified, but internal order sync pending",
        payment_status: payment.order_status,
        order_id: effective_internal_order_id,
        cf_order_id: order_id,
        no_order_record: true
      });
    }

    if (result.outcome === "in_progress") {
      return res.status(202).json({ status: "PENDING", cf_order_id: order_id, event_id: result.event_id });
    }

    // "recorded" or "already_recorded"
    return res.status(200).json({
      message: "Customer payment verified",
      payment,
      event_id: result.event_id,
      cf_order_id: order_id,
      updated_event: result.updated_event
    });
  } catch (error) {
    console.error("❌ verifyCustomerPayment UNEXPECTED ERROR:", error?.response?.data || error.message);
    if (error.response) {
      console.error("Error Status:", error.response.status);
      console.error("Error Data:", JSON.stringify(error.response.data, null, 2));
    }
    return res.status(500).json({ error: error.message, details: error?.response?.data });
  }
};

const getPaymentByOrderId = async (req, res) => {
  const { order_id } = req.body;

  if (!order_id) {
    return res.status(400).json({ message: "Missing required field: order_id" });
  }

  try {
    const clientId = process.env.CASHFREE_CLIENT_ID_PG;
    const clientSecret = process.env.CASHFREE_CLIENT_SECRET_PG;
    const apiVersion = "2025-01-01";

    const headers = {
      "x-client-id": clientId,
      "x-client-secret": clientSecret,
      "x-api-version": apiVersion,
      "Content-Type": "application/json",
    };

    const url = process.env.IS_DEV === "true"
      ? `https://sandbox.cashfree.com/pg/orders/${order_id}/payments`
      : `https://api.cashfree.com/pg/orders/${order_id}/payments`;

    const response = await axios.get(url, { headers });

    const paymentData = response.data;

    return res.status(200).json({
      status: "SUCCESS",
      message: "Payment details fetched successfully",
      order_id,
      payments: paymentData,
    });
  } catch (error) {
    console.error("❌ getPaymentByOrderId error:", error?.response?.data || error.message);

    return res.status(500).json({
      status: "FAILED",
      message: "Failed to fetch payment details",
      error: error?.response?.data || error.message,
    });
  }
};

export default {
  createOrder,
  verifyPayment,
  sendInvoice,
  handleWebhook,
  getPaymentSession,
  verifyCustomerPayment,
  getPaymentByOrderId
};
