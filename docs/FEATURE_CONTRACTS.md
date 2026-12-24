# Feature Contracts

This file defines how major POS features are connected.

Codex must check this file before changing any related feature.

---

## 1. Pricing Contract

Pricing is linked with:

- Item master
- Item price
- Customer price list
- POS Profile price list
- POS Profile currency
- POS Profile company
- Pricing Rule
- UOM conversion
- Manual rate change
- Discount percentage
- Discount amount
- Tax calculation
- Cart total
- Payment total
- Sales Invoice payload
- Print receipt
- Offline cache

Rules:

- Price must be resolved from one shared pricing flow.
- Manual rate should not be overwritten unless ERPNext behavior requires it.
- Customer price list should take priority over POS Profile price list when configured.
- Pricing changes must check POS Profile price list and customer-specific price list priority.
- UOM conversion must not inflate or deflate prices incorrectly.
- Multi-currency conversion must be handled consistently.
- Discount percentage and discount amount must not fight each other.
- Cart totals, payment totals, invoice payload, and printed totals must match.

---

## 2. Discount Contract

Discount is linked with:

- Item row
- Cart summary
- Invoice total
- Additional discount
- Payment screen
- Print receipt
- Backend invoice payload

Rules:

- Discount percentage and discount amount must remain synchronized.
- Changing one discount field must not reset item rate incorrectly.
- Zero rate should not be created unless explicitly allowed.
- Total discount must match printed and submitted invoice values.
- Discount logic should not be duplicated across screens.

---

## 3. Cart Contract

Cart is linked with:

- Item search
- Barcode scan
- UOM selection
- POS Profile warehouse
- POS Profile customer
- POS Profile company
- Batch/serial logic
- Stock validation
- Pricing
- Discounts
- Taxes
- Payments
- Offline storage
- Sales Invoice creation
- Printing

Rules:

- Cart state is the source for visible cart data.
- Derived totals must be calculated consistently.
- Avoid separate total calculation logic in multiple screens.
- Cart should survive offline/online transitions safely.
- Large carts must remain performant.
- Cart defaults must respect POS Profile configuration.

---

## 4. Offline Cache Contract

Offline cache is linked with:

- Items
- Prices
- Customers
- Stock
- POS Profile
- POS Profile configuration
- Cart
- Sales Invoice sync
- Printing
- App version updates

Rules:

- Cached data shape must match API data shape as much as possible.
- Missing or stale cache must not crash the app.
- New build/version changes must not leave old IndexedDB data in a broken state.
- Sync transformations must be backward compatible where possible.
- Offline mode must use the same business rules as online mode wherever possible.
- Offline cache must refresh safely when POS Profile configuration changes.
- Offline pricing data must not depend on a record having been used online
  previously.
- Item Prices must preserve price list, UOM, currency, customer, and validity.
- Pricing Rule sync must include customer/group rules before a customer is
  selected offline.
- Multi-currency sync must cover price-list, invoice, company, and payment
  account currencies, including dated Currency Exchange records.
- Disabled, deleted, or out-of-scope pricing records must be removed locally.
- A lost realtime connection must not put the till offline while the server
  answers an HTTP request.
- An offline till must check the server and restart the realtime connection by
  itself, with one timer and at least once a minute, unless the cashier chose
  "Go Offline". The pause has a random part, so that many tills do not come back
  in the same second.
- Only an answer of the application makes a till online: `/api/method/ping` must
  answer with `pong`. Static files, the page of a network sign-in, an error page and
  a working realtime connection do not count. The colour of the navbar icon follows
  the same rule as its text. An online till asks about once a minute.
- While the till is not online, a red bar across every page must say so, how
  many sales are waiting, and that they have not been sent. It must not hide or
  push away an action.
- Nothing is sent while the cashier PIN is locked. When only the server knows that
  the till is locked, the sync stops and asks for the PIN, for sales, customers,
  payments and cash movements alike. The till recognises that answer by its type
  `TerminalLockedError`, not by its text.
- While the till is online and unlocked, waiting sales are sent, and old copies of
  online sales are looked up, about once a minute without a message, for example after
  a reload in the middle of a sync.
- While sales are stored only on the till, the navbar must always show how many
  are waiting. A sync the cashier asked for must never be skipped silently.
- Nothing may delete the POS database or its journals while sales, payments,
  customers, or cash movements in it are unconfirmed. "Clear Cache" keeps them
  and clears the rest. Every function that deletes the database must call
  `assertOfflineDataCanBeCleared` first.
- A waiting sale leaves the list only when the server has submitted it. If the
  server refuses it, the cashier is told which sale and why, and a draft on the
  server does not complete it.
- A sale that was cancelled on the server is never entered again by a retry. The
  server answers with the cancelled invoice, the sale leaves the list, and the
  cashier is told.
- An unsent sale has no delete button. The cashier can send it, or say that it is
  entered already where the till cannot know that.
- The till stores a copy of an online sale before it sends it. An answer of the
  server removes the copy, also a refusal. Without an answer the sale becomes a
  waiting sale with the same request ID. After a server error or too many requests
  the sale stays on the screen and the copy stays too. A copy is never sent by
  itself. A copy older than two minutes is looked up on the server and shown to the
  cashier if the server does not have the sale. A younger one is left alone, because
  another tab may still be sending the sale.
- A sale that is sent later is posted at the time it was made. The server limits
  that time to the period between the opening of the shift and now, because the
  clock of a till can be wrong. A posting date the cashier chose is kept.
- An attempt fails a queued entry only when the server refused that entry. A
  locked till, a missing answer, a server error, too many requests or an expired
  session does not count, and the sync stops there. The entries behind it stay as
  they were and go first in the next sync. After a server error the till waits five
  minutes with that entry. Any other answer, also a bad request, is a refusal.
- A sync nobody asked for leaves a sale alone that the server refused less than 15
  minutes ago. After five refusals it is never sent by itself again, also when a
  draft exists. It is listed separately with the reason and a "Try again" button.
- An update must still send the sales the previous version left waiting. A sale that
  version gave up, or one the server had refused, may have been entered by hand
  since. The cashier sees time, amount and items and chooses "Send" or "Already
  entered". The till never sends such a sale by itself, also not when it was being
  sent during the update. A kept error the till cannot read counts as a refusal.
- One request ID is one document. Saving a draft again updates the draft of the
  same request, even if the till never learned its name.
- A sync must not empty the stock list or other data that offline sales need.

---

## 5. Printing Contract

Printing is linked with:

- Cart data
- Invoice data
- Customer
- Taxes
- Discounts
- UOM
- Payment methods
- QZ Tray
- Browser print
- ERPNext print format
- POS Profile print format
- POS Profile letter head

Rules:

- Printed totals must match submitted invoice totals.
- QZ Tray and browser print should use the same final invoice values.
- Receipt formatting changes must not change business calculations.
- Print output should not calculate totals differently from the invoice payload.
- Print settings should respect POS Profile configuration where applicable.

---

## 6. Customer Contract

Customer selection is linked with:

- Customer price list
- Credit limit/outstanding balance if implemented
- Cart pricing refresh
- Taxes
- Discounts
- Sales Invoice payload
- Payment screen
- Print receipt
- Offline customer cache

Rules:

- Customer change must refresh all dependent pricing/tax fields safely.
- Customer-specific price list must be respected.
- Offline customer data must not crash pricing logic if optional fields are missing.

---

## 7. UOM Contract

UOM is linked with:

- Item master
- Barcode
- Price list
- Conversion factor
- Stock quantity
- Rate
- Discount
- Cart total
- Sales Invoice payload
- Print receipt

Rules:

- UOM conversion must be applied consistently.
- Rate must not be inflated because of wrong conversion direction.
- Quantity, stock, and invoice payload must use compatible UOM data.

---

## 8. POS Profile Contract

POS Profile is linked with:

- Company
- Warehouse
- Cost Center
- Customer
- Customer price list fallback
- POS Profile price list
- Currency
- Taxes and Charges
- Payment Methods
- Write Off Account
- Change Amount Account
- Stock validation
- Item filtering
- Customer filtering
- Offline cache
- Sync logic
- Sales Invoice payload
- Print format
- QZ Tray receipt
- POS opening and closing

Rules:

- POS Profile must be checked before changing any POS behavior.
- Do not hardcode company, warehouse, price list, payment method, tax, or print behavior.
- Customer-specific price list should take priority when configured, then POS Profile price list should be used as fallback.
- Stock, warehouse, and invoice payload must respect POS Profile configuration.
- Payment screen must respect payment methods configured in POS Profile.
- Print and receipt logic must respect POS Profile print settings where applicable.
- Offline cache must load and store POS Profile-dependent data safely.
- Custom POS Profile fields must be considered when present.

---

## 9. Item Exchange Contract

Item exchange is linked with:

- Original submitted Sales Invoice
- Return Sales Invoice
- Replacement Sales Invoice
- Customer and receivable account
- Pricing, discounts, taxes, UOM, and stock validation
- Payment difference and customer credit
- POS Profile return and exchange settings
- ERPNext payment reconciliation
- Printing, reports, and exchange audit records

Rules:

- Return and replacement documents must be submitted together in one online request.
- Both documents must use the same company, POS Profile, customer, and currency.
- The customer pays only the positive difference after applying the return credit.
- Excess return value remains customer credit unless an explicit refund flow is implemented.
- Exchange submission must be idempotent and must not use the offline invoice outbox.
- ERPNext/Frappe version 15 and 16 must use their supported credit-note reconciliation contract.
- POS Invoice mode must remain disabled until an equivalent reconciliation path is verified.
- Cancelling an exchange must reverse the reconciliation journal before cancelling the replacement and return invoices.
- Completed exchange audit records must not be deleted until every linked submitted document has been cancelled.
- An in-progress online exchange must survive a same-tab refresh without changing cashier, POS Profile, company, or opening shift scope.
- A lost submit response must recover the completed exchange by client request ID instead of creating another return or replacement invoice.
- Persisted exchange state must be cleared when the exchange finishes, is cancelled, expires, or belongs to a different cashier/POS scope.
