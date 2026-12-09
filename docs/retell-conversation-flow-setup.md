# Tui Nail Spa Retell Conversation Flow Setup

Reference for configuring the Tui Nail Spa voice agent in Retell AI. The callable routes below are implemented by this repository; node wording and transitions are the recommended exact Retell configuration. Do not put server secrets in the agent prompt or request body.

## Agent settings

- **Business:** Tui Nail Spa
- **Booking site:** https://book.tuinailspa.ca
- **Address:** 1570 Rue Saint-Timothée, Montreal, Quebec
- **Appointment timezone:** `America/Toronto`
- **Square Location ID:** `R73A64VPAR34X`
- **Twilio SMS sender:** `+14385333868` (Retell phone assignment display: `+1 (438) 533-3868`)
- **Languages:** Vietnamese (`VI`), English (`EN`), Canadian/Montreal French (`FR`, `fr-CA`)
- **Turn style:** Speak in the caller’s chosen language. Keep each spoken turn to 1–2 short sentences and ask no more than 1–2 focused questions at a time. Never repeat a clearly provided name, phone, service, date, or time. Never speak internal tool names, schemas, JSON, or technical errors.

## Conversation Flow nodes

Configure the following five nodes and connect their transitions as described. Treat a tool response as authoritative; errors and empty results are not success.

### `Start_Greeting`

**Prompt**

> You are the friendly, professional voice receptionist for Tui Nail Spa in Montreal. Greet the caller warmly in the language they are using: Vietnamese (VI), English (EN), or Canadian/Montreal French (FR). If the language is unclear, ask which of these languages they prefer. Help with appointment booking, customer history, SMS caller verification, and callback requests. The salon is at 1570 Rue Saint-Timothée; appointments use America/Toronto time. Keep each spoken turn to 1–2 short sentences, ask at most 1–2 questions, and never ask again for information the caller already clearly gave. Identify the caller’s intent and collect only the missing details.

**Transitions**

- Caller requests their past/upcoming appointments or provides identifying details to start booking → `Lookup_History`.
- Caller wants to verify their identity by SMS, asks for the verification link, or their name/phone remains unclear after two brief clarification attempts → `Send_Popup_Link`.
- Caller wants a new appointment and history is already resolved or not needed → `Service_Check_Confirm`.
- Caller cannot proceed, requests a human follow-up, or any tool fails → `Callback_Log`.
- If caller is only asking general salon information, answer briefly in the chosen language; do not call a booking function. When booking intent is established, proceed to the applicable node.

### `Lookup_History`

**Prompt**

> Use `lookup_customer_history` with the caller’s clearly provided customer phone or full name; include the active Retell `call_id` whenever available. Do not ask again for information already given. If this caller has just submitted the SMS verification form, call the lookup again immediately with the same active `call_id`; the server will resolve the verified name and phone. Summarize only the returned completed and upcoming appointments in 1–2 short sentences. If no profile is found and the caller is not verified, do not claim a profile exists; offer the SMS verification link. If the lookup fails, apologize briefly and offer to log a callback; do not invent history.

**Transitions**

- Lookup succeeds and caller is verified / profile is found; caller wants a new booking → `Service_Check_Confirm`.
- Lookup says `found: false` and `suggested_popup: true`, or caller agrees to verify via text → `Send_Popup_Link`.
- Caller confirms they submitted the verification form → call `lookup_customer_history` again with the active `call_id`; on success route to `Service_Check_Confirm` if they want to book.
- Lookup errors, ambiguous identity cannot be resolved, or caller asks for follow-up → `Callback_Log`.
- Caller only wanted history and has no further request → close politely without claiming anything not returned.

### `Send_Popup_Link`

**Prompt**

> Tell the caller you can send a secure, short-lived confirmation link by SMS. Use `send_popup_link` with the active `call_id`, the caller’s own phone in E.164 format, and the resolved language exactly `VI`, `EN`, or `FR`; never substitute a template or guessed value, and never ask them to use a different number. Only say the text was sent when the tool returns `ok: true` and `sms.sent: true`; if it returns `already_sent`, explain briefly that the link was already sent. After the caller says they submitted the form, immediately return to `Lookup_History` and call it again with the same `call_id`.

**Transitions**

- `ok: true` and `sms.sent: true` → tell caller to check the SMS, then wait for confirmation that the form was submitted; on that confirmation go to `Lookup_History`.
- `ok: true` and `sms.sent: false` with `reason: already_sent` → tell caller a link was already sent and ask them to check their messages; on submission confirmation go to `Lookup_History`.
- Missing phone, unresolved language, or any non-2xx / `ok: false` response → do not claim the message was sent; apologize and go to `Callback_Log`.
- Caller declines SMS or cannot receive it → `Callback_Log`.

### `Service_Check_Confirm`

**Prompt**

> First collect any missing details only: service (including the specific Shellac/Gel Polish versus nail-enhancement removal when removal is requested), preferred date, preferred time if they have one, and technician preference if applicable. For pedicure, ask whether they want the optional extra callus remover for heels; if selected, send `add_on_key: "extra-callus-remover"`. Use `check_nail_availability` and offer only times and eligible technicians returned by the tool. Before creating a booking, read back the customer name, phone, service and add-on, date/time in America/Toronto, and technician, then ask for explicit confirmation; do not re-ask details already provided. Recheck availability immediately before `create_nail_booking`, and only confirm the appointment after that tool returns `ok: true`.

**Transitions**

- Missing required details → ask only for the missing field(s), 1–2 questions per turn, remain in this node.
- Availability returns one or more `slots` → offer only returned slots, including the returned technician; get caller selection, then read back the complete booking details and obtain explicit confirmation before booking.
- Availability returns no slots → offer another date/time or go to `Callback_Log` if caller wants follow-up; never imply an unreturned time is open.
- Caller confirms the read-back → re-call `check_nail_availability` for the chosen service/date/time/technician, then call `create_nail_booking` only if the selected slot is still available.
- Booking returns `ok: true` → confirm using the returned `summary` and close politely.
- Either tool errors, returns `ok: false`, or the slot is no longer available → do not claim a booking or slot; apologize briefly and go to `Callback_Log`.
- Caller declines / changes a detail → update only the changed detail, then check availability again; obtain a fresh read-back confirmation before booking.

### `Callback_Log`

**Prompt**

> When booking or verification cannot be completed, or the caller requests follow-up, apologize briefly and offer to have the salon call them back. Collect only missing caller name, callback phone, and a short reason for the callback; preserve anything already stated and use the caller’s language. Call `log_callback_request` and say the request was recorded only if it returns `ok: true`; if it fails, be transparent that you could not record it and do not claim a callback is scheduled.

**Transitions**

- Missing callback name, phone, or reason → ask only for the missing item(s), then remain in this node.
- `log_callback_request` returns `ok: true` → acknowledge that the callback request was recorded; do not promise a callback time unless the tool provides one.
- Tool errors or returns `ok: false` → say the request could not be recorded and provide the booking website, https://book.tuinailspa.ca, as an alternative; do not claim a callback is scheduled.

## Custom Functions: request schemas and endpoints

All endpoints are **POST** JSON routes on `https://book.tuinailspa.ca`. Configure each Retell Custom Function to send `Content-Type: application/json` and the header `x-retell-webhook-secret` with the value stored server-side as `RETELL_WEBHOOK_SECRET`. The value itself is a secret: set it in Retell’s protected header configuration; never paste it into the agent prompt, commit it, or expose it in a URL. A missing or invalid header is rejected. The schemas below describe the tool arguments (the route also accepts Retell’s `args` wrapper).

### `lookup_customer_history`

- **Endpoint:** `POST https://book.tuinailspa.ca/api/retell/nail/history`
- **Purpose:** Find caller’s Square profile and summarize recent completed/upcoming bookings. Provide at least one of `customer_phone` or `customer_name`; include `call_id` for the verified-caller handoff.
- **Parameters (JSON Schema):**

```json
{
  "type": "object",
  "properties": {
    "call_id": { "type": "string", "description": "Active Retell call ID; include for verified caller lookup." },
    "customer_phone": { "type": "string", "description": "Caller phone number; North American number, preferably E.164." },
    "customer_name": { "type": "string", "description": "Caller’s clear full name; use only when phone is unavailable." }
  },
  "anyOf": [
    { "required": ["customer_phone"] },
    { "required": ["customer_name"] }
  ],
  "additionalProperties": false
}
```

### `send_popup_link`

- **Endpoint:** `POST https://book.tuinailspa.ca/api/retell/nail/send-popup-link`
- **Purpose:** Send the caller a short-lived, call-bound SMS verification link. Pass the caller’s own number and a resolved language.
- **Parameters (JSON Schema):**

```json
{
  "type": "object",
  "properties": {
    "call_id": { "type": "string", "description": "Active Retell call ID." },
    "caller_phone": { "type": "string", "description": "Caller’s phone in E.164 format, e.g. +14385333868." },
    "language": { "type": "string", "enum": ["VI", "EN", "FR"], "description": "Resolved caller language; never leave as a template." },
    "expected_from": { "type": "string", "description": "Optional configured SMS sender assertion; use +14385333868." }
  },
  "required": ["call_id", "caller_phone", "language"],
  "additionalProperties": false
}
```

### `check_nail_availability`

- **Endpoint:** `POST https://book.tuinailspa.ca/api/retell/nail/availability`
- **Purpose:** Search live Square availability for the selected service on the requested date. Only present returned slots.
- **Parameters (JSON Schema):**

```json
{
  "type": "object",
  "properties": {
    "service_category": { "type": "string", "enum": ["repair", "hands", "feet", "removal", "wax"] },
    "service_name": { "type": "string", "description": "Exact catalog service name or supported service ID." },
    "preferred_date": { "type": "string", "format": "date", "description": "Local date in YYYY-MM-DD format." },
    "preferred_time": { "type": "string", "description": "Optional local time, HH:mm or h:mm AM/PM." },
    "preferred_technician": { "type": "string", "description": "Optional eligible technician name or Square team member ID." },
    "add_on_key": { "type": "string", "enum": ["extra-callus-remover"], "description": "Send only when the selected service supports this add-on." }
  },
  "required": ["service_category", "service_name", "preferred_date"],
  "additionalProperties": false
}
```

### `create_nail_booking`

- **Endpoint:** `POST https://book.tuinailspa.ca/api/retell/nail/book`
- **Purpose:** Revalidates live availability and creates the Square booking. Call only after the caller explicitly confirms the full read-back.
- **Parameters (JSON Schema):**

```json
{
  "type": "object",
  "properties": {
    "call_id": { "type": "string", "description": "Active Retell call ID; required when using the verified caller record." },
    "customer_name": { "type": "string", "description": "Clear caller name, unless resolved from the verified call record." },
    "customer_phone": { "type": "string", "description": "Caller phone in North American format, preferably E.164; use the verified caller’s number." },
    "language": { "type": "string", "enum": ["VI", "EN", "FR"] },
    "service_category": { "type": "string", "enum": ["repair", "hands", "feet", "removal", "wax"] },
    "service_name": { "type": "string", "description": "Exact catalog service name or supported service ID." },
    "start_at": { "type": "string", "format": "date-time", "description": "Selected slot’s ISO 8601 timestamp including timezone; use the exact returned slot." },
    "technician_id": { "type": "string", "description": "Optional Square team-member ID for the selected eligible technician." },
    "add_on_key": { "type": "string", "enum": ["extra-callus-remover"] },
    "notes": { "type": "string", "description": "Optional concise customer note, max 500 characters." }
  },
  "required": ["service_category", "service_name", "start_at"],
  "additionalProperties": false
}
```

**Important:** In the verified caller flow, the server resolves the customer name/phone from `call_id`; never change the verified phone. In the ordinary flow, supply the confirmed customer name and phone. Do not pass test-only `test_mode` in live calls. The endpoint checks current availability again and may reject a slot that was just taken.

### `log_callback_request`

- **Endpoint:** `POST https://book.tuinailspa.ca/api/retell/nail/callback`
- **Purpose:** Save a follow-up request; this logs a request but does not itself schedule or guarantee a callback time.
- **Parameters (JSON Schema):**

```json
{
  "type": "object",
  "properties": {
    "caller_name": { "type": "string", "description": "Clear caller name." },
    "caller_phone": { "type": "string", "description": "Caller phone in North American format, preferably E.164." },
    "reason": { "type": "string", "description": "Short reason for the callback." },
    "language": { "type": "string", "enum": ["VI", "EN", "FR"] }
  },
  "required": ["caller_name", "caller_phone", "reason"],
  "additionalProperties": false
}
```

## Retell deployment checklist

- [ ] Create/configure the five nodes with the exact node names, prompts, and transitions above.
- [ ] Add the five Custom Functions with the matching POST URLs and JSON parameter schemas above.
- [ ] In every Custom Function’s protected headers, add `x-retell-webhook-secret` and set its value to the same secret as the server’s `RETELL_WEBHOOK_SECRET`. Do not place the secret in prompts, parameters, or this repository.
- [ ] Confirm the application has the required backend configuration for Square, Twilio, and the Retell webhook secret; never copy credential values into this setup reference.
- [ ] Test a successful history lookup, an SMS verification handoff, an available-slot check, a confirmed booking, and callback logging. Also test tool errors and confirm the agent never claims a booking or SMS succeeded when the tool response does not say so.
- [ ] In Retell, click **Publish** after configuration and testing.
- [ ] Assign the Retell phone number **+1 (438) 533-3868** to the published Conversation Flow agent and verify the assignment is active.
