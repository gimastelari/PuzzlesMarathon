# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A static marketing/fundraising site for Puzzles Marathon, a community event supporting the autism
community, plus a small Express/Stripe backend that handles paid registrations. Deployed at
puzzlesmarathon.com (see `CNAME`), likely via GitHub Pages for the static site. There is no build
step, bundler, or framework — every page is a hand-written, self-contained HTML file.

## Running things

There is no root-level build/lint/test tooling.

**Frontend (static site):** open the `.html` files directly in a browser, or serve the repo root
with any static file server (e.g. `npx serve .`). Nothing needs to be compiled.

**Backend (`backend/`):**
```bash
cd backend
npm install
npm start          # node server.js, listens on PORT or 3000
```
It expects a `.env` file in `backend/` with at least `STRIPE_SECRET_KEY` (no `.env.example` exists —
check with whoever manages Stripe before touching payment code). It also creates/uses a local SQLite
file `backend/registrations.db` (via `sqlite`/`sqlite3`), auto-creating the `registrations` table on
boot. There are no automated tests and no linter configured anywhere in the repo.

`backend/send-receipts-from-csv.js` is a one-off manual script (reads `payments.csv`, resends Stripe
receipts). It requires `csv-parser`, which is **not** in `backend/package.json`/`package-lock.json` —
`npm install csv-parser` before running it.

## Architecture

**Frontend:** each top-level `*.html` file is a fully standalone page — Tailwind is pulled in per-page
via the CDN `<script src="https://cdn.tailwindcss.com">`, fonts via Google Fonts `<link>` tags, and all
styling/JS lives in inline `<style>`/`<script>` blocks in that same file. There are no shared `.css`/`.js`
files, no templating, and no includes — shared visual language (colors like `#0B3C6D`, fonts Fredoka/
Poppins, card shapes) is simply copy-pasted across pages, so UI changes generally need to be repeated
file-by-file.

Assets live under `assets/img` (photos, logo, gallery images served by the backend — see below) and
`assets/videos`.

**Backend:** `backend/server.js` is one flat Express app (no routers/controllers split) exposing:
- `POST /save-registration` — stores a registration's form payload as JSON in SQLite, returns a
  `registrationId`. Always called *before* checkout.
- `POST /create-session`, `/create-donation-session`, `/create-gardening-session`,
  `/create-gameshow-tickets-session`, `/create-gameshow-sponsor-session`, `/create-wreath-session` —
  one Stripe Checkout–session creator per event/flow, each with its own hardcoded `priceMap` (prices
  are always decided server-side so the browser can't tamper with them — see the wreath early-bird
  logic for an example) and its own `success_url`/`cancel_url` pointing back at specific static pages.
- `POST /finalize-registration` — called from the `*-success.html` pages after Stripe redirects back;
  verifies `payment_status === "paid"` via `stripe.checkout.sessions.retrieve`, looks up the saved
  registration by the `registrationId` in the session's `metadata`, and (if the saved payload includes
  a `formspreeUrl`) forwards the registration data to Formspree so it lands in the org's inbox/sheet.
- `GET /api/gallery` + static mount at `/gallery` — lists and serves image files from
  `assets/img/gallery` for the gallery page.

**Payment flow pattern** (same shape on `donate.html`, `game-show.html`, `wreath-making.html`,
`gardening.html`): the page defines a hardcoded backend base URL constant (named `API_BASE`, `BACKEND`,
or `CONFIG.backend` depending on the file — always
`https://puzzles-marathon-backend.onrender.com`, i.e. there's no local/staging toggle in the frontend
code), then on submit: `POST /save-registration` → `POST /create-*-session` → redirect the browser to
the returned Stripe `url`. The matching `*-success.html` page reads `session_id` from the query string
and calls `POST /finalize-registration` to confirm payment and trigger the Formspree forward.

**Formspree-only forms:** simpler pages with no payment (`volunteer.html`, `join-the-community.html`,
`get-involved.html`) skip the backend entirely and `fetch()` straight to their own Formspree endpoint
(each uses a different form ID, e.g. `https://formspree.io/f/xojgppaj`).

## Adding a new paid event/program

Following the existing pattern (e.g. copy `wreath-making.html` + its `create-wreath-session` /
`wreath-success.html` trio) means touching four places: the new/edited form page, a new
`/create-<event>-session` route in `server.js` with its own price map and success/cancel URLs, a new
`payment-success-*.html` (or `*-success.html`) page that calls `/finalize-registration`, and — if
registrants should receive a copy of their submission via email/sheet — a `formspreeUrl` in the data
payload sent to `/save-registration`.
