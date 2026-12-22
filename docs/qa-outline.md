# QA outline: Sahel self-declaration, before public launch

Covers the Sahel app service, the declaration API (`/api/v1`), the database, the farmer / investigator / head portals and the CSV exports.

## 0. Settle these first

Found from the screenshots, the code, and an offline run of the API validation. Each needs a fix or a written decision before full testing.

| # | Issue | How known | Who |
|---|---|---|---|
| K1 | **Data model mismatch.** Sahel asks *location → animal types*; we store *animal type → locations*. Herders are asked once per location in Sahel but stored per type and location. A location with 3 types may count its herders 3 times. | Screens, schema. How Sahel sends it is unconfirmed | Both |
| K2 | **Herder question differs.** Sahel: "registered **at the site**". Portal: "registered on **the farmer's residency**". | Screen 4, portal form | PAAF decides |
| K3 | **Consent sentence differs.** Sahel omits "في هذا الإقرار" and "الكاملة". We record a hash of *our* text as what the farmer accepted. Also check the text behind the terms link. | Screen 1, `legal.ts` | Sahel |
| K4 | **Count limits differ.** Sahel allows 8 digits; the API rejects anything above 10,000,000. | Screen 5, offline run | Sahel |
| K5 | **Updates replace everything.** Sahel makes the farmer retype; leaving out a site or type deletes it. | README, save code | PAAF + Sahel |
| K6 | **No location sanity check.** London, or swapped lat/lng, is accepted. Nothing compares the point with the gathering point (screen 6: "العبدلي" with coordinates in the Kuwait City area). | Offline run, screen 6 | Us |
| K7 | **Shared text plus link fails.** "Dropped pin https://maps.app.goo.gl/…" is unresolved, although farmers may paste exactly that. | Offline run | Us |
| K8 | **All-zero declaration is accepted** (0 animals, 0 males, 0 herders). So is 777 males out of 777 (screen 6); only the audit page warns. | Offline run, screen 6 | PAAF decides |
| K9 | **Error numbering may not match Sahel.** API errors count sites within an animal type ("الموقع 1"), not Sahel's location numbers. | Code | Both |
| K10 | **Portal updates are not transactional.** A failure midway can leave a declaration with no animals. A portal and Sahel save at the same moment could duplicate animal groups (inferred, not reproduced). | `farmer/actions.ts` | Us |
| K11 | **Wording and layout.** "تابع إن كان الطلب مسموحاً" reads like an internal note; the chipped-count label and page title are cut off; coordinates show about 15 decimals. | Screens 2, 5, 6 | Sahel |

## 1. Setup

- **Ask Sahel** whether there is a test version of the service that can point at a test copy of our portal. Destructive cases (C, F, G) belong there.
- **If testing in production**, limit it to testers: run `npm run access -- status` and note it, then `registration only <ids>` and `updates only <ids>`. Superusers bypass these switches, so do not test the switches with one.
- Back up the database first. Keep a list of test civil IDs and remove their declarations afterwards (`reset:declaration`). Legal acceptance records stay.
- **Testers needed:** never declared; already declared; name missing from the farmer list; not on the list; audit started; declaration closed; blocked.
- **Devices:** Android and iPhone, old and new, light and dark mode, large font, Arabic and English phone language.

## 2. Sahel screens

Record for each case: what Sahel showed, and what reached the database.

### A. Consent and identity (screens 1–2)
- A1 Continue stays disabled until both boxes are ticked.
- A2 Terms link opens, is complete, scrolls, and returns without losing the ticks.
- A3 Name and civil ID match the signed-in person and our farmer list; long names wrap.
- A4 Farmer with no name on file: name is sent, saved, and shown in the portal.
- A5 Not on the list, blocked, registration closed, updates closed, audit started, closed: each gets a clear Arabic message **at the start**, not after filling everything.

### B. Phones (screen 3)
- B1 Accept 8 digits starting 2, 5, 6, 9. Reject 0, 1, 3, 4, 7, 8. Confirm landlines (2) are intended.
- B2 7 digits, 9 digits, spaces, `+965`, `00965`, pasted text, Arabic digits (٩٩٠٠٠٠٠١).
- B3 Second number: empty, valid, invalid, same as first, added then cleared. Appears on review and in the database.

### C. Locations (screen 4)
- C1 Every gathering point saves as the matching value (الوفرة، الجهراء، كبد، العبدلي، ميناء عبدالله).
- C2 Animal types: each alone, each pair, all three. "الكل" ticks all; unticking one clears "الكل".
- C3 Links: Android share, iPhone share, dropped pin, named place, Apple Maps, WhatsApp location, plain `29.1234, 47.9876`, Arabic digits.
- C4 Bad input: empty, random text, non-map URL, text plus link (K7), deleted short link, very long string, outside Kuwait, swapped order (K6).
- C5 **Open the saved coordinates on a map** and compare with the real pin, for every link type.
- C6 Herders: 0, 1, large, very large, decimal, negative, Arabic digits.
- C7 The "?" help opens and matches what actually works.

### D. Counts and more locations (screen 5)
- D1 Chipped and males: empty, 0, 1, equal, males above chipped, leading zeros, decimal, negative, Arabic digits, 10,000,000 / 10,000,001 / 99,999,999 (K4).
- D2 Females on review = chipped − males, for every type and location.
- D3 One section per ticked type, none for unticked types.
- D4 Add 2, 3 and 10+ locations. Find the limit (API: 50 per type).
- D5 Same type at two locations 99 m, 100 m and 101 m apart. Under 100 m must be refused with a message naming the right locations (K9).
- D6 Different types at the same coordinates must be accepted.

### E. Review and submit (screen 6)
- E1 Every entered value appears, correctly, for every location and type, including the second phone.
- E2 Back from review, change one value or remove a type or location: review and database reflect it. Is there a way to delete a location at all?
- E3 Back arrow and ✕ on every screen: what is kept, and is there a warning before losing data?
- E4 Success screen shows a transaction number equal to the database ID.
- E5 Double tap "تأكيد الإرسال": one declaration only.
- E6 Force a server rejection (e.g. D5): Sahel shows the Arabic message, the farmer can fix it, nothing is half saved.

## 3. Lifecycle and cross-channel

| # | Scenario | Expected |
|---|---|---|
| F1 | First submission | Created; legal acceptance recorded with source = Sahel client |
| F2 | Resubmit identical data | Unchanged; no revision |
| F3 | Change one field | Updated; revision with the correct difference, shown on the audit page |
| F4 | Remove a site or type (K5) | Farmer is clearly told before confirming |
| F5 | Submit in Sahel, open in portal | All values identical, same number |
| F6 | Edit in portal, then open Sahel | Sahel treats it as an update |
| F7 | Portal and Sahel save together; two phones save together | One consistent declaration, no duplicate groups (K10) |
| F8 | Investigator starts audit or closes while farmer is mid-form | Submit refused with a clear message; data untouched |
| F9 | Head reopens a closed declaration | Editing follows the audit and switch rules again |
| F10 | Switch changes mid-form | Refused at submit with a clear message |
| F11 | Legal version changes mid-form | Sahel re-shows the new text |

## 4. Data consistency (Sahel → database → portals → exports)

For at least 10 varied declarations (one type, all types, many sites, Arabic digits, maximum values), compare field by field:

- G1 Sahel review screen vs `GET …/declaration` vs database vs portal form.
- G2 No extra, missing, reordered or merged sites. Herder totals match what the farmer meant (K1).
- G3 CSV exports `declared`, `all-farmers`, `not-declared`, `low-heads`: totals and counts match; Arabic opens correctly in Excel.
- G4 Low-heads flag at 49 / 50 total heads.
- G5 Audit grouping at 750 / 751 chipped at one gathering point (small group vs single farmer). Updates that cross the line or change gathering point move the farmer correctly.
- G6 Male warning at 100 heads (5 / 6 males) and above (5%).
- G7 Full dry run: declare in Sahel → assign → audit with a chip file → print → approve → export. Site 2 in the audit is the same site 2 the farmer declared.

## 5. Failures and network

- H1 Airplane mode, weak signal, or app sent to background at each step.
- H2 Connection lost just after confirm: a retry must not duplicate, and the farmer can tell whether it was saved.
- H3 Our portal stopped, database stopped, slow Google link (up to 8 s per redirect): Sahel shows a friendly Arabic message, no false success.
- H4 Restart our server: service recovers by itself.
- H5 Leave the form open for a long time, then submit.

## 6. Security and privacy

- I1 Ask Sahel to confirm the civil ID comes only from their sign-in and that the API key stays on their server.
- I2 No key, wrong key, revoked key: refused. Separate keys for test and production; rehearse rotation.
- I3 Restrict who can reach the API (IP allow list) and add rate limiting. A key can read and replace any farmer's declaration.
- I4 Certificate chain valid from Sahel's servers; note the expiry date and who renews it.
- I5 Text such as `=1+1` or `<script>` in name or link is harmless in portal and exports.
- I6 Logs contain no API keys or full personal data. `PACI_MODE` is `live` in production.

## 7. Load and operations

- J1 Load test **submissions** through the API on a test copy. The current Locust test covers sign-in and browsing only.
- J2 Simulate the deadline-day peak after a mass notification.
- J3 Restore last night's backup to another machine; keep copies off the server.
- J4 Sahel notification button opens this service (production ID 802); test with staff before any mass send.
- J5 Name a contact on both sides for launch week, and agree how to pause (`npm run access -- all off`).

## 8. Questions for the Sahel team

1. Exact request sent for one location with three types? (settles K1)
2. Do you send `latitude`/`longitude`, or only the link? Do you use `/locations/resolve`?
3. Which checks run in the app, and which error messages from us do you display?
4. Is the form ever pre-filled on update?
5. Do you use `If-Match` / `If-None-Match`, and what is your timeout and retry behaviour?
6. Is the legal text fetched from `GET /legal`, or copied into the app?

## 9. Go / no-go

- All K items fixed or accepted in writing by PAAF.
- No open defect that loses, changes or duplicates data, or records the wrong consent.
- G1–G7 match exactly; backup restore proven.
- Test data removed, switches set back, final run of F1, F3 and G1 on production.

**Order:** K items and section 8 → A–E → F and G → H to J → go / no-go.

**Defect log columns:** ID, case, device, civil ID (test), steps, expected, actual, screenshot, severity (blocker / major / minor), owner, status.
