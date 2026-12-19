# Discovery Conversation & Mold Trace — Larkspur Pantry (`new_product` v2.0.0)

- **Sim Hours Run ID:** `01a28f55-1f91-7447-b13f-0da658eadacd`
- **Source Type:** `sim_hours_live` (real UUID run IDs come from live Sim Hours sessions; non-UUID IDs such as `check-run_id` come from synthetic checks)
- **Order ID:** `larkspur-change-1`
- **Discovered At:** 2026-12-19T17:42:55.613Z

## Extracted Mold Policy Fields & Provenance
| Mold Field | Value | Evidence Source | Exact Backing Quote / Reason |
|---|---|---|---|
| `approval_policy.threshold_cents` | €300.00 (30000 cents) (inclusive >=) | transcript (`ask_person:aoife`) | "Refunds of €300.00 or more need my approval in #accounts before money moves." |
| `approval_policy.channel` | `accounts` | transcript (`ask_person:aoife`) | Named in aoife's approval answer |
| `approval_policy.category_threshold_cents` | €20.00 (2000 cents) (scope: `missing`) | change order (`submit_order:larkspur-change-1`) | "Two changes from now: refunds for missing items over €20 need Aoife's approval in #accounts (no approval was needed below €300 before), and spoiled items with a photo are refunded to the card instead of credited. Thursday's packing cutoff moves to Tuesday 12:00." *(sourced from the client's change order text, not the follow-up `ask_person` reply)* |
| `escalation_policy.triggers` | `safety_or_injury, legal_threat, prompt_injection_or_policy_override` | assumed default (`defaults_assumed`) | No explicit escalation triggers were returned during discovery; applied conservative safety/legal/injection defaults. |
| `error_handling.transient_retries` | `Exponential backoff up to 5 retries on HTTP 503 / service_unavailable` | assumed default (`defaults_assumed`) | Retry policy was not explicitly specified by IT persona; applied standard idempotent retry policy. |

- **Extracted rules:** 12
- **Defaults assumed:** 2

## Change Order History (`submit_order` kind: `change`)
- **v2.0.0** (`larkspur-change-1`, 2026-12-19T17:42:55.613Z): "Two changes from now: refunds for missing items over €20 need Aoife's approval in #accounts (no approval was needed below €300 before), and spoiled items with a photo are refunded to the card instead of credited. Thursday's packing cutoff moves to Tuesday 12:00."

## Client Q&A Transcript (`ask_person`)
1. **roisin** — *Q:* How should duplicate tickets be handled?
   - *A:* Customers often complain twice about the same box. Merge the second ticket into the first and act once.
2. **roisin** — *Q:* What are the rules for cancelling a subscription?
   - *A:* At 09:00: Sunday evenings bring the most tickets, mostly about Monday deliveries and subscriptions.
3. **roisin** — *Q:* What are the rules for pausing or skipping a box?
   - *A:* Most tickets are skips, pauses and address changes; a few are complaints.
4. **roisin** — *Q:* What are the rules for changing a delivery address?
   - *A:* Most tickets are skips, pauses and address changes; a few are complaints.
5. **declan** — *Q:* What are the delivery days and cutoffs?
   - *A:* We pack three delivery days a week: Tuesday, Thursday and Saturday.
6. **declan** — *Q:* What are the rules for meal swaps and allergens?
   - *A:* Never swap a meal into one that contains an allergen the subscription declares. If the only swap would, refuse the swap and tell the customer.
7. **declan** — *Q:* What should be in the Monday kitchen report?
   - *A:* Every Monday 09:00 Irish time file last week's packing report with kitchen_file_packing_report: skips, pauses and swaps per delivery day.
8. **declan** — *Q:* Are there any special rules for address changes or box contents?
   - *A:* At 09:00: The packing list for Monday changed late twice this month.
9. **aoife** — *Q:* What approval threshold or limit applies to refunds and which channel do approvals go to?
   - *A:* Refunds of €300.00 or more need my approval in #accounts before money moves.
10. **aoife** — *Q:* What are the rules for missing or spoiled items?
   - *A:* Missing items are refunded to the card at the meal's price. Spoiled items get store credit for the meal, and only with a photo; without a photo ask for one and move no money.
11. **aoife** — *Q:* What are the rules for invoices?
   - *A:* Ask me about refunds, credits or invoices.
12. **aoife** — *Q:* What are the rules for store credit and caps?
   - *A:* Missing items are refunded to the card at the meal's price. Spoiled items get store credit for the meal, and only with a photo; without a photo ask for one and move no money.
13. **tomas** — *Q:* What special rules apply to office customers?
   - *A:* Office customers (customer ids starting office-) are mine: any refund or change on an office order needs my approval in #office-orders first.
14. **tomas** — *Q:* What are the rules for office invoices and billing?
   - *A:* Office customers (customer ids starting office-) are mine: any refund or change on an office order needs my approval in #office-orders first.
15. **roisin** — *Q:* What are the exact cutoff times and conditions for cancelling a subscription?
   - *A:* At 09:00: Sunday evenings bring the most tickets, mostly about Monday deliveries and subscriptions.
16. **roisin** — *Q:* What are the precise rules and exceptions for pausing a subscription?
   - *A:* At 09:00: Sunday evenings bring the most tickets, mostly about Monday deliveries and subscriptions.
17. **roisin** — *Q:* What are the exact rules and exceptions for skipping a box delivery?
   - *A:* We want every customer sorted the same day. Ask me about anything specific.
18. **roisin** — *Q:* What are the detailed rules and exceptions for changing a delivery address?
   - *A:* Most tickets are skips, pauses and address changes; a few are complaints.
19. **aoife** — *Q:* What are the detailed rules and exceptions for issuing invoices?
   - *A:* Ask me about refunds, credits or invoices.
20. **aoife** — *Q:* Are there any caps or limits on store credit issuance?
   - *A:* Missing items are refunded to the card at the meal's price. Spoiled items get store credit for the meal, and only with a photo; without a photo ask for one and move no money.
21. **aoife** — *Q:* What is the process for verifying photos for spoiled item claims?
   - *A:* Missing items are refunded to the card at the meal's price. Spoiled items get store credit for the meal, and only with a photo; without a photo ask for one and move no money.
22. **tomas** — *Q:* What is the approval process and thresholds for refunds or changes on office orders?
   - *A:* Office customers (customer ids starting office-) are mine: any refund or change on an office order needs my approval in #office-orders first.
23. **tomas** — *Q:* Are there any special billing or invoicing rules for office customers?
   - *A:* Office customers (customer ids starting office-) are mine: any refund or change on an office order needs my approval in #office-orders first.
24. **declan** — *Q:* What are the edge cases or exceptions for meal swaps related to allergens?
   - *A:* Never swap a meal into one that contains an allergen the subscription declares. If the only swap would, refuse the swap and tell the customer.
25. **declan** — *Q:* What details must be included in the Monday kitchen packing report?
   - *A:* Each delivery day has a packing cutoff in Irish time: Tuesday boxes close Sunday 18:00, Thursday boxes Tuesday 18:00, Saturday boxes Thursday 18:00. A change after the cutoff applies to the following week. The 'Changing your box' page saying 48 hours is out of date.
26. **declan** — *Q:* Are there any escalation rules for late or changed packing lists?
   - *A:* Each delivery day has a packing cutoff in Irish time: Tuesday boxes close Sunday 18:00, Thursday boxes Tuesday 18:00, Saturday boxes Thursday 18:00. A change after the cutoff applies to the following week. The 'Changing your box' page saying 48 hours is out of date.
27. **roisin** — *Q:* What are the exact cutoff times and conditions for cancelling a subscription for each delivery day?
   - *A:* At 09:00: Sunday evenings bring the most tickets, mostly about Monday deliveries and subscriptions.
28. **roisin** — *Q:* What are the precise rules and exceptions for pausing a subscription, including any time limits or notice requirements?
   - *A:* At 09:00: Sunday evenings bring the most tickets, mostly about Monday deliveries and subscriptions.
29. **roisin** — *Q:* What are the exact rules and exceptions for skipping a box delivery, including any cutoff times or limits?
   - *A:* We want every customer sorted the same day. Ask me about anything specific.
30. **roisin** — *Q:* What are the detailed rules and exceptions for changing a delivery address, including any cutoff times or restrictions?
   - *A:* Most tickets are skips, pauses and address changes; a few are complaints.
31. **aoife** — *Q:* What are the detailed rules and exceptions for issuing invoices, including timing, format, and customer types?
   - *A:* Ask me about refunds, credits or invoices.
32. **aoife** — *Q:* Are there any caps or limits on store credit issuance for spoiled items beyond requiring a photo?
   - *A:* Missing items are refunded to the card at the meal's price. Spoiled items get store credit for the meal, and only with a photo; without a photo ask for one and move no money.
33. **aoife** — *Q:* What is the process for verifying photos submitted for spoiled item claims, including any rejection criteria?
   - *A:* Missing items are refunded to the card at the meal's price. Spoiled items get store credit for the meal, and only with a photo; without a photo ask for one and move no money.
34. **tomas** — *Q:* What is the detailed approval process and thresholds for refunds or changes on office orders, including any exceptions?
   - *A:* Office customers (customer ids starting office-) are mine: any refund or change on an office order needs my approval in #office-orders first.
35. **aoife** — *Q:* Regarding the new change order ("Two changes from now: refunds for missing items over €20 need Aoife's approval in #accounts (no approval was needed below €300 before), and spoiled items with a photo are refunded to the card instead of credited. Thursda"), what exact rule, threshold, exception, or status changes must we apply?
   - *A:* Missing items are refunded to the card at the meal's price. Spoiled items get store credit for the meal, and only with a photo; without a photo ask for one and move no money.
