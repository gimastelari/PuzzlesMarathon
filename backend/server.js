const express = require("express");
const cors = require("cors");
const Stripe = require("stripe");
const dotenv = require("dotenv");
const sqlite3 = require("sqlite3");
const { open } = require("sqlite");

const fs = require("fs");
const path = require("path");

dotenv.config();

const app = express();
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

// =====================
// MIDDLEWARE
// =====================
app.use(cors());
app.use(express.json());

// =====================
// DATABASE (SQLite)
// =====================
let db;

(async () => {
  db = await open({
    filename: "./registrations.db",
    driver: sqlite3.Database,
  });

  await db.exec(`
    CREATE TABLE IF NOT EXISTS registrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT,
      data TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // forwarded_at marks registrations already sent to Formspree, so refreshing
  // a success page doesn't send a duplicate. Added to existing databases here.
  const columns = await db.all("PRAGMA table_info(registrations)");
  if (!columns.some(c => c.name === "forwarded_at")) {
    await db.exec("ALTER TABLE registrations ADD COLUMN forwarded_at DATETIME");
  }

  console.log("Database ready");
})();

// =====================
// HEALTH CHECK
// =====================
app.get("/health", (req, res) => {
  res.json({ status: "ok" });
});

// =====================
// SAVE REGISTRATION (PRE-PAYMENT)
// =====================
app.post("/save-registration", async (req, res) => {
  try {
    const { type, data } = req.body;

    const result = await db.run(
      "INSERT INTO registrations (type, data) VALUES (?, ?)",
      type,
      JSON.stringify(data)
    );

    res.json({ registrationId: result.lastID });
  } catch (err) {
    console.error("Save registration failed:", err);
    res.status(500).json({ error: "Failed to save registration" });
  }
});

// =====================
// CREATE CHECKOUT SESSION (PARTICIPANT / VENDOR / SPONSOR)
// =====================
app.post("/create-session", async (req, res) => {
  try {
    const { type, registrationId } = req.body;

    const priceMap = {
      participant: 2500,
      vendor: 5000,
      sponsor_silver: 30000,
      sponsor_gold: 15000,
    };

    let amount = priceMap[type];

    if (!amount) {
      return res.status(400).json({ error: "Invalid checkout type" });
    }

    /*
    CHECK DISCOUNT CODE FOR PARTICIPANTS
    */
    if (type === "participant" && registrationId) {

      const registration = await db.get(
          "SELECT data FROM registrations WHERE id = ?",
          registrationId, 
      );

      let code = ""; 

      if(registration) {
        const formData = JSON.parse(registration.data);
        code = (formData.discount_code || "").trim().toUpperCase();
      }

      const validCodes = ["STUDENT2026", "OTF2026"]; 

      if (validCodes.includes(code)) {
        amount = 2000; // $20 instead of $25
      }
    }

    const successPageMap = {
      participant: "payment-success-participant.html",
      vendor: "payment-success-vendor.html",
      sponsor_silver: "payment-success-sponsor.html",
      sponsor_gold: "payment-success-sponsor.html",
    };

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      line_items: [
        {
          price_data: {
            currency: "usd",
            product_data: {
              name: `Puzzles Marathon – ${type}`,
            },
            unit_amount: amount,
          },
          quantity: 1,
        },
      ],
      success_url: `https://puzzlesmarathon.com/${successPageMap[type]}?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: "https://puzzlesmarathon.com",
      metadata: {
        registrationId,
        type,
      },
    });

    res.json({ url: session.url });
  } catch (err) {
    console.error("Stripe session failed:", err);
    res.status(500).json({ error: "Stripe error" });
  }
});

// =====================
// CREATE DONATION SESSION
// =====================
app.post("/create-donation-session", async (req, res) => {
  try {
    const { amount, registrationId } = req.body;

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      line_items: [
        {
          price_data: {
            currency: "usd",
            product_data: {
              name: "Puzzles Marathon Donation",
            },
            unit_amount: amount * 100,
          },
          quantity: 1,
        },
      ],
      success_url:
        "https://puzzlesmarathon.com/payment-success-donation.html?session_id={CHECKOUT_SESSION_ID}",
      cancel_url: "https://puzzlesmarathon.com",
      metadata: {
        registrationId,
        type: "donation",
      },
    });

    res.json({ url: session.url });
  } catch (err) {
    console.error("Donation session failed:", err);
    res.status(500).json({ error: "Stripe error" });
  }
});

// =====================
// GARDENING PROGRAM — CREATE CHECKOUT SESSION
// =====================
app.post("/create-gardening-session", async (req, res) => {
  try {
    const { type, registrationId } = req.body;

    const priceMap = {
      participant_full: 8000,   // $80
      participant_day:  3000,   // $30
      vendor:           5500,   // $55
      sponsor_weekly:   10000,  // $100
      sponsor_main:     25000,  // $250
    };

    const amount = priceMap[type];
    if (!amount) return res.status(400).json({ error: "Invalid type" });

    const labelMap = {
      participant_full: "Gardening Program — Full Pass",
      participant_day:  "Gardening Program — Single Day Pass",
      vendor:           "Gardening Program — Food Vendor",
      sponsor_weekly:   "Gardening Program — Weekly Sponsor",
      sponsor_main:     "Gardening Program — Main Sponsor",
    };

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      line_items: [{
        price_data: {
          currency: "usd",
          product_data: { name: labelMap[type] },
          unit_amount: amount,
        },
        quantity: 1,
      }],
      success_url: `https://puzzlesmarathon.com/gardening-success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url:  `https://puzzlesmarathon.com/gardening.html`,
      metadata: { registrationId, type },
    });

    res.json({ url: session.url });
  } catch (err) {
    console.error("Gardening session error:", err);
    res.status(500).json({ error: "Stripe error" });
  }
});

// =====================
// GAME SHOW — CREATE TICKETS CHECKOUT SESSION
// (supports a mixed cart: any combo of general / table / vip)
// =====================
app.post("/create-gameshow-tickets-session", async (req, res) => {
  try {
    const { registrationId, tickets } = req.body;

    const priceMap = {
      general: { amount: 9000,  name: "Puzzles Game Show — General Admission" },
      table:   { amount: 64000, name: "Puzzles Game Show — Table Deal" },
      vip:     { amount: 10000, name: "Puzzles Game Show — VIP Table Seat" },
    };

    const line_items = Object.entries(tickets || {})
      .filter(([ticketType, qty]) => Number(qty) > 0 && priceMap[ticketType])
      .map(([ticketType, qty]) => ({
        price_data: {
          currency: "usd",
          product_data: { name: priceMap[ticketType].name },
          unit_amount: priceMap[ticketType].amount,
        },
        quantity: Number(qty),
      }));

    if (line_items.length === 0) {
      return res.status(400).json({ error: "No tickets selected" });
    }

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      line_items,
      success_url: `https://puzzlesmarathon.com/gameshow-success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `https://puzzlesmarathon.com/game-show.html`,
      metadata: { registrationId, type: "gameshow_tickets" },
    });

    res.json({ url: session.url });
  } catch (err) {
    console.error("Game show ticket session error:", err);
    res.status(500).json({ error: "Stripe error" });
  }
});

// =====================
// GAME SHOW — CREATE SPONSOR CHECKOUT SESSION
// =====================
app.post("/create-gameshow-sponsor-session", async (req, res) => {
  try {
    const { registrationId, tier } = req.body;

    const priceMap = {
      presenting: { amount: 250000, name: "Puzzles Game Show — Presenting Sponsor" },
      main:       { amount: 50000,  name: "Puzzles Game Show — Main Sponsor" },
      community:  { amount: 25000,  name: "Puzzles Game Show — Community Sponsor" },
      supporting: { amount: 10000,  name: "Puzzles Game Show — Supporting Sponsor" },
    };

    const chosen = priceMap[tier];
    if (!chosen) {
      return res.status(400).json({ error: "Invalid sponsor tier" });
    }

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      line_items: [{
        price_data: {
          currency: "usd",
          product_data: { name: chosen.name },
          unit_amount: chosen.amount,
        },
        quantity: 1,
      }],
      success_url: `https://puzzlesmarathon.com/gameshow-success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `https://puzzlesmarathon.com/game-show.html`,
      metadata: { registrationId, type: "gameshow_sponsor" },
    });

    res.json({ url: session.url });
  } catch (err) {
    console.error("Game show sponsor session error:", err);
    res.status(500).json({ error: "Stripe error" });
  }
});

// =====================
// WREATH MAKING CLASS — CREATE CHECKOUT SESSION
// (one line item, quantity = number of seats)
// =====================
app.post("/create-wreath-session", async (req, res) => {
  try {
    const { registrationId, seats, session: classSession } = req.body;

    // Early bird $15 through Sat Oct 18, 2026 (11:59 PM Eastern), $30 after.
    // Price is decided here on the server so it can't be changed in the browser.
    const EARLY_BIRD_ENDS = Date.parse("2026-10-19T04:00:00Z");
    const isEarlyBird = Date.now() < EARLY_BIRD_ENDS;
    const SEAT_PRICE = isEarlyBird ? 1500 : 3000;

    const sessionNames = {
      nov14: "Sat Nov 14 · LEAD Danbury",
      nov21: "Sat Nov 21 · Steck's Nursery (Bethel)",
    };
    if (!sessionNames[classSession]) {
      return res.status(400).json({ error: "Invalid class date" });
    }

    const qty = parseInt(seats, 10);
    if (!qty || qty < 1 || qty > 10) {
      return res.status(400).json({ error: "Invalid number of seats" });
    }

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      line_items: [{
        price_data: {
          currency: "usd",
          product_data: {
            name: `Holiday Wreath Making Class — ${sessionNames[classSession]}${isEarlyBird ? " (Early Bird)" : ""}`,
          },
          unit_amount: SEAT_PRICE,
        },
        quantity: qty,
      }],
      success_url: `https://puzzlesmarathon.com/wreath-success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `https://puzzlesmarathon.com/wreath-making.html`,
      metadata: { registrationId, type: "wreath_class" },
    });

    res.json({ url: session.url });
  } catch (err) {
    console.error("Wreath session error:", err);
    res.status(500).json({ error: "Stripe error" });
  }
});

// =====================
// PUZZLES 5K FESTIVAL 2027 — CREATE CHECKOUT SESSION
// Individual: $20 early bird through Sun Jan 31, 2027 (11:59 PM Eastern), $25 after.
// Running group: $20 per runner (min 6), early bird and regular.
// Price and runner count are read from the saved registration on the
// server so they can't be changed in the browser.
// =====================
app.post("/create-5k-2027-session", async (req, res) => {
  try {
    const { registrationId } = req.body;

    const row = registrationId && await db.get(
      "SELECT type, data FROM registrations WHERE id = ?",
      registrationId
    );
    if (!row || row.type !== "5k_2027") {
      return res.status(400).json({ error: "Registration not found" });
    }
    const data = JSON.parse(row.data);

    const EARLY_BIRD_ENDS = Date.parse("2027-02-01T05:00:00Z");
    const isEarlyBird = Date.now() < EARLY_BIRD_ENDS;
    const GROUP_MIN = 6;
    const GROUP_MAX = 200;

    let unitAmount, quantity, name;
    if (data.registration_type === "individual") {
      unitAmount = isEarlyBird ? 2000 : 2500;
      quantity = 1;
      name = `Puzzles 5K Festival 2027 — Individual Runner${isEarlyBird ? " (Early Bird)" : ""}`;
    } else if (data.registration_type === "group") {
      quantity = Array.isArray(data.runners) ? data.runners.length : 0;
      if (quantity < GROUP_MIN || quantity > GROUP_MAX) {
        return res.status(400).json({ error: `Groups need between ${GROUP_MIN} and ${GROUP_MAX} runners` });
      }
      unitAmount = 2000;
      name = `Puzzles 5K Festival 2027 — Running Group: ${String(data.group_name || "").slice(0, 80)}`;
    } else {
      return res.status(400).json({ error: "Invalid registration type" });
    }

    const email = String(data.email || "").trim();
    const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      line_items: [{
        price_data: {
          currency: "usd",
          product_data: { name },
          unit_amount: unitAmount,
        },
        quantity,
      }],
      ...(validEmail && {
        customer_email: email,
        // receipt_email makes Stripe send a receipt even if receipts are off in the dashboard
        payment_intent_data: {
          receipt_email: email,
          description: "Puzzles 5K Festival 2027 registration — Sat May 15, 2027, Candlewood Lake Park, Danbury CT",
        },
      }),
      success_url: `https://puzzlesmarathon.com/puzzles-5k-2027-success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `https://puzzlesmarathon.com/puzzles-5k-2027.html#registration`,
      metadata: { registrationId: String(registrationId), type: "5k_2027" },
    });

    res.json({ url: session.url });
  } catch (err) {
    console.error("5K 2027 session error:", err);
    res.status(500).json({ error: "Stripe error" });
  }
});

// =====================
// FINALIZE REGISTRATION (POST-PAYMENT)
// =====================
app.post("/finalize-registration", async (req, res) => {
  try {
    const { sessionId } = req.body;

    const session = await stripe.checkout.sessions.retrieve(sessionId);

    if (session.payment_status !== "paid") {
      return res.status(400).json({ error: "Payment not completed" });
    }

    const registrationId = session.metadata.registrationId;

    const row = await db.get(
      "SELECT data FROM registrations WHERE id = ?",
      registrationId
    );

    if (!row) {
      return res.status(404).json({ error: "Registration not found" });
    }

    const parsedData = JSON.parse(row.data);

    // formspreeUrl is stored in the payload — fall back to req.body for old marathon registrations
    const formspreeUrl = parsedData.formspreeUrl || req.body.formspreeUrl;

    if (formspreeUrl) {
      // Claim the registration first so a refresh (or two tabs) can't forward it twice.
      const claim = await db.run(
        "UPDATE registrations SET forwarded_at = CURRENT_TIMESTAMP WHERE id = ? AND forwarded_at IS NULL",
        registrationId
      );

      if (claim.changes === 1) {
        try {
          const fsRes = await fetch(formspreeUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: row.data,
          });
          if (!fsRes.ok) throw new Error(`Formspree responded ${fsRes.status}`);
        } catch (err) {
          // Release the claim so the next visit to the success page retries.
          await db.run("UPDATE registrations SET forwarded_at = NULL WHERE id = ?", registrationId);
          throw err;
        }
      }
    }

    res.json({
      status: "ok",
      type: session.metadata.type,
      registrationId,
      session_selection: parsedData.session || "",
      event_day: parsedData.event_day || parsedData.vendor_date || parsedData.sponsor_date || "",
    });
  } catch (err) {
    console.error("Finalize failed:", err);
    res.status(500).json({ error: "Finalize failed" });
  }
});

app.get("/api/gallery", (req, res) => {

  const galleryPath = path.join(__dirname, "assets/img/gallery");

  fs.readdir(galleryPath, (err, files) => {

    if (err) {
      return res.status(500).json({ error: "Unable to load gallery" });
    }

    const imageFiles = files.filter(file =>
      file.toLowerCase().endsWith(".jpg") ||
      file.toLowerCase().endsWith(".jpeg") ||
      file.toLowerCase().endsWith(".png")
    );

    res.json(imageFiles);

  });

});

app.use("/gallery", express.static(path.join(__dirname, "assets/img/gallery")));

// =====================
// START SERVER
// =====================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Backend running on port ${PORT}`);
});