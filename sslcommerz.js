// SSLCommerz SANDBOX (demo) rent payment
const express = require("express");
const crypto = require("crypto");

const SESSION_URL = "https://sandbox.sslcommerz.com/gwprocess/v4/api.php";
const VALIDATION_URL =
  "https://sandbox.sslcommerz.com/validator/api/validationserverAPI.php";

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

// An error whose message is safe to show to the user
class PayError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

module.exports = function registerSslcommerz(
  app,
  { client, ObjectId, verifyToken, verifyMember }
) {
  const db = client.db("HSNTower");
  const apartments = db.collection("apartmentsCollection");
  const memberships = db.collection("membersApartmentCollection");
  const coupons = db.collection("couponsCollection");
  const payments = db.collection("paymentsCollection");
  const orders = db.collection("paymentOrdersCollection");

  const form = express.urlencoded({ extended: false });
  const backendUrl = () => (process.env.BACKEND_URL || "").replace(/\/+$/, "");

  // Sends errors back instead of crashing the server
  const safe = (handler) => async (req, res) => {
    try {
      await handler(req, res);
    } catch (error) {
      if (!(error instanceof PayError)) console.error("SSLCommerz:", error.message);
      res.status(error.status || 500).send({
        message: error instanceof PayError ? error.message : "Payment service error",
      });
    }
  };

  // The amount is always calculated here. The app never sends a price.
  async function getQuote(email, couponCode) {
    const membership = await memberships.findOne({ UserEmail: email });
    if (!membership) throw new PayError("No apartment record found.", 404);

    const savedRent = Number(membership.rent ?? membership.Rent);
    let rent = savedRent;

    const apartmentId = String(membership.apartmentId || "");
    if (/^[a-f0-9]{24}$/i.test(apartmentId)) {
      const apartment = await apartments.findOne({ _id: new ObjectId(apartmentId) });
      if (apartment) {
        rent = Number(apartment.rent);
        if (Number.isFinite(savedRent) && savedRent !== rent) {
          throw new PayError("Your rent record does not match. Contact the admin.", 409);
        }
      }
    }
    if (!(rent > 0)) throw new PayError("Rent was not found. Contact the admin.");

    let discount = 0;
    const code = typeof couponCode === "string" ? couponCode.trim() : "";
    if (code) {
      const coupon = await coupons.findOne({ couponCode: code });
      discount = Number(coupon?.discountPercentage);
      if (!coupon || coupon.availability !== true || !(discount > 0 && discount <= 100)) {
        throw new PayError("This coupon is invalid or unavailable.");
      }
    }

    const total = Math.round(rent * (100 - discount)) / 100;
    return { rent, discount, total, coupon: code };
  }

  // Confirms a payment with SSLCommerz. Data posted to our URLs is never trusted.
  async function settle(tranId, valId) {
    const order = await orders.findOne({ _id: tranId });
    if (!order || order.status === "PAID" || !valId) return order;

    const query = new URLSearchParams({
      val_id: valId,
      store_id: process.env.SSL_STORE_ID,
      store_passwd: process.env.SSL_STORE_PASSWORD,
      format: "json",
    });
    const response = await fetch(`${VALIDATION_URL}?${query}`, {
      signal: AbortSignal.timeout(15000),
    });
    const data = await response.json();

    const paidAmount = Number(data.currency_amount || data.amount);
    const currency = data.currency_type || data.currency;
    const valid =
      ["VALID", "VALIDATED"].includes(data.status) &&
      data.tran_id === tranId &&
      currency === "BDT" &&
      Math.abs(paidAmount - order.total) < 0.01;
    if (!valid) return order;

    // Risky payments are held for manual checking
    if (String(data.risk_level) === "1") {
      await orders.updateOne({ _id: tranId }, { $set: { status: "HELD", valId } });
      return { ...order, status: "HELD" };
    }

    const paidAt = new Date().toISOString();
    // _id = tranId, so repeated callbacks cannot create a second record
    try {
      await payments.updateOne(
        { _id: tranId },
        {
          $setOnInsert: {
            email: order.email,
            month: order.month,
            year: order.year,
            rent: order.rent,
            discount: order.discount,
            amount: order.total,
            currency: "BDT",
            transactionId: tranId,
            method: data.card_type || "SSLCommerz",
            date: paidAt,
          },
        },
        { upsert: true }
      );
    } catch (error) {
      if (error.code !== 11000) throw error; // already saved by another callback
    }
    await orders.updateOne(
      { _id: tranId },
      { $set: { status: "PAID", valId, paidAt } }
    );
    return { ...order, status: "PAID" };
  }

  // Page shown in the phone's browser, with a way back to the app
  function resultPage(res, order) {
    const status = order?.status || "NOT FOUND";
    let link = "";
    if (order?.returnUrl) {
      const join = order.returnUrl.includes("?") ? "&" : "?";
      link = `${order.returnUrl}${join}tranId=${order._id}`;
    }
    const htmlLink = link.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
    const scriptLink = JSON.stringify(link).replace(/</g, "\\u003c");
    res.type("html").send(`<!doctype html>
<meta name="viewport" content="width=device-width, initial-scale=1">
<body style="font-family:sans-serif;text-align:center;padding:48px 16px">
<h2>Payment status: ${status}</h2>
${link ? `<p><a href="${htmlLink}">Return to the app</a></p>
<script>window.location.href = ${scriptLink};</script>` : "<p>Please return to the app.</p>"}
</body>`);
  }

  // Only allow links that open our app (or Expo Go during development)
  function checkReturnUrl(value) {
    const schemes = ["exp", "exps", process.env.APP_SCHEME].filter(Boolean);
    const ok =
      typeof value === "string" &&
      value.length < 300 &&
      !/[\s"'<>\\]/.test(value) &&
      schemes.some((scheme) => value.startsWith(`${scheme}://`));
    return ok ? value : "";
  }

  app.post("/sslcommerz/quote", verifyToken, verifyMember, safe(async (req, res) => {
    res.send(await getQuote(req.user.email, req.body.coupon));
  }));

  app.post("/sslcommerz/init", verifyToken, verifyMember, safe(async (req, res) => {
    const { SSL_STORE_ID, SSL_STORE_PASSWORD } = process.env;
    if (!SSL_STORE_ID || !SSL_STORE_PASSWORD || !backendUrl()) {
      throw new PayError("Payment is not configured on the server.", 500);
    }

    const email = req.user.email;
    const { month, coupon, returnUrl } = req.body;
    const year = Number(req.body.year);
    const phone = String(req.body.phone || "");
    const thisYear = new Date().getFullYear();

    if (!MONTHS.includes(month) || !Number.isInteger(year) || Math.abs(year - thisYear) > 1) {
      throw new PayError("Select a valid month and year.");
    }
    if (!/^01\d{9}$/.test(phone)) {
      throw new PayError("Enter an 11 digit phone number starting with 01.");
    }

    for (const status of ["PAID", "HELD"]) {
      if (await orders.findOne({ email, month, year, status })) {
        throw new PayError(
          status === "PAID" ? "This month is already paid." : "A payment for this month is under review.",
          409
        );
      }
    }

    const quote = await getQuote(email, coupon);
    if (quote.total < 10 || quote.total > 500000) {
      throw new PayError("SSLCommerz accepts amounts from 10 to 500000 BDT.");
    }

    const tranId = "HSN" + crypto.randomBytes(12).toString("hex"); // max 30 characters
    await orders.insertOne({
      _id: tranId,
      email,
      month,
      year,
      ...quote,
      status: "PENDING",
      returnUrl: checkReturnUrl(returnUrl),
      createdAt: new Date().toISOString(),
    });

    const body = new URLSearchParams({
      store_id: SSL_STORE_ID,
      store_passwd: SSL_STORE_PASSWORD,
      total_amount: quote.total.toFixed(2),
      currency: "BDT",
      tran_id: tranId,
      success_url: `${backendUrl()}/sslcommerz/success`,
      fail_url: `${backendUrl()}/sslcommerz/fail`,
      cancel_url: `${backendUrl()}/sslcommerz/cancel`,
      ipn_url: `${backendUrl()}/sslcommerz/ipn`,
      product_name: `Rent ${month} ${year}`,
      product_category: "Rent",
      product_profile: "non-physical-goods",
      shipping_method: "NO",
      num_of_item: "1",
      cus_name: req.user.name || email,
      cus_email: email,
      cus_phone: phone,
      cus_add1: "HSN Tower",
      cus_city: "Dhaka",
      cus_postcode: "1000",
      cus_country: "Bangladesh",
    });

    const response = await fetch(SESSION_URL, {
      method: "POST",
      body,
      signal: AbortSignal.timeout(12000),
    });
    const data = await response.json();

    if (data.status !== "SUCCESS" || !data.GatewayPageURL) {
      await orders.updateOne({ _id: tranId }, { $set: { status: "FAILED" } });
      throw new PayError(data.failedreason || "Could not start the payment.", 502);
    }
    res.send({ url: data.GatewayPageURL, tranId });
  }));

  app.get("/sslcommerz/status/:tranId", verifyToken, verifyMember, safe(async (req, res) => {
    const order = await orders.findOne({ _id: req.params.tranId });
    if (!order || order.email !== req.user.email) {
      throw new PayError("Payment not found.", 404);
    }
    const { status, month, year, total } = order;
    res.send({ tranId: order._id, status, month, year, total });
  }));

  // SSLCommerz posts to these URLs
  app.post("/sslcommerz/success", form, safe(async (req, res) => {
    const order = await settle(String(req.body.tran_id || ""), String(req.body.val_id || ""));
    resultPage(res, order);
  }));

  app.post("/sslcommerz/ipn", form, safe(async (req, res) => {
    await settle(String(req.body.tran_id || ""), String(req.body.val_id || ""));
    res.send("OK");
  }));

  for (const [path, status] of [["fail", "FAILED"], ["cancel", "CANCELLED"]]) {
    app.post(`/sslcommerz/${path}`, form, safe(async (req, res) => {
      const tranId = String(req.body.tran_id || "");
      // Only a pending order can change. A verified payment can still become PAID later.
      await orders.updateOne({ _id: tranId, status: "PENDING" }, { $set: { status } });
      resultPage(res, await orders.findOne({ _id: tranId }));
    }));
  }
};