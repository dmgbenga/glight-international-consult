# Glight Tech Mentors

Website for **Glight International Consult Limited**, branded **Glight Tech Mentors**.

- **Brand:** Education. Innovation. Technology.
- **Tagline:** Tech Mentor Your Child for the Future.
- **Motto:** Learn. Build. Grow. Innovate. Shine.
- **Official site:** <https://glight-international-consult.vercel.app>

## Project architecture

The public website is a dependency-free, multi-page HTML/CSS/JavaScript site. Shared navigation, footer, announcements and form interactions live in `assets/js/script.js`; page content and SEO metadata live in the root HTML pages. Images, including Glight's supplied logo and learning photos, are local to `assets/images`; supplied videos are local to `assets/videos`.

The public registration page embeds a Google Form whose responses are linked to a Google Sheets spreadsheet. Vercel also serves Node.js serverless functions in `api/`, including the legacy direct-registration API and admin dashboard; those functions do not receive the current Google Form responses. The legacy dashboard uses an administrator email/password configured in Vercel and signed, `HttpOnly` session cookies. There is no frontend framework, package installation or build step.

GitHub is the source repository; Vercel is required to run the API functions. GitHub Pages alone cannot provide the secure registration API or admin dashboard.

## Pages

- Home: `index.html`
- About: `about.html`
- Coding & Robotics: `coding-robotics.html`
- School Partnerships: `school-partnerships.html`
- IT Solutions: `it-solutions.html`
- Training & Workshops: `training-workshops.html`
- Contact: `contact.html`
- Online Student Registration: `register.html`
- Privacy Notice: `privacy.html`
- Admin sign-in and dashboard: `admin.html`

Testimonials are published only after Glight has permission to use the wording and attribution. Announcements are edited in `assets/data/announcements.json`; use an array of objects with `title` and `summary`, and optional ISO `date` and `url` properties. Content is rendered as text, not executable HTML.

## Student registration and privacy

The public registration form is for a parent or legal guardian. It collects the guardian's contact details, student name, age, class, programme interest, physical/online learning mode, parental consent and optional additional information. Google Forms validates the age as 3–18 and the email address, and does not require respondents to sign in. Responses are saved to the spreadsheet linked from the form's Responses tab, and new-response email notifications are enabled for the form owner. Undergraduates and graduates seeking specialist IT skills can contact Glight directly.

The current public form does not use `/api/register`; its responses are not shown in the legacy administrator dashboard. Review current responses in Google Forms or its linked spreadsheet, and restrict spreadsheet sharing to staff who need access. The legacy API and dashboard remain available for older direct-API records.

## Legacy registration API and administrator setup

The legacy `/api/register` endpoint validates age 3–18, a listed programme, learning mode and consent. It writes records and rate-limit digests to Google Sheets through server-side service-account credentials and returns a unique `GL-YYYY-...` reference without returning submitted student information. Its administrator dashboard supports search, programme/mode/status filters, pagination, status updates, authorised deletion, CSV export and registration totals.

The server stores a keyed digest—not a raw IP address—to limit registrations to five attempts per digest in a 15-minute window. Google Sheets does not support atomic rate-limit updates, so concurrent requests may exceed that limit. Treat the sheet-based limit as best-effort and enable an additional Vercel Firewall or equivalent rate limit for `/api/register` before accepting public submissions. Expired digests are cleared by a daily Vercel Cron task.

Registration notifications use Resend from the server. When configured, the API emails a confirmation to the parent/guardian and a minimal new-registration alert to Glight. Registration data is written to the sheet before email is attempted; a notification failure does not invalidate a stored registration. The form reports when an email could not be confirmed, so do not resubmit solely to retry email.

For the current Google Form and any future use of the legacy API, Glight should approve a student-record retention schedule and review the privacy notice and consent language against applicable privacy requirements. The privacy notice flags these decisions rather than making unsupported legal or data-retention claims.

## Legacy Google Sheets API and administrator setup

The following service-account and Vercel setup is for the legacy `/api/register` endpoint and admin dashboard. It is not needed for responses submitted through the current public Google Form.

1. Create a private Google spreadsheet and enable the Google Sheets API in its Google Cloud project.
2. Create a service account and share the spreadsheet with its email as an **Editor**. Keep the sheet restricted to authorised staff.
3. The API creates the `Registrations` and `RateLimits` tabs on first use if they do not already exist, and initializes their headers:
   - `Registrations`, columns A–Q: `Reference`, `Received At (UTC)`, `Parent/Guardian Name`, `Parent/Guardian Email`, `Parent/Guardian Phone`, `Student Name`, `Age`, `Class/Year`, `Programme`, `Learning Mode`, `Additional Information`, `Guardian Consent`, `Status`, `Guardian Consent Name`, `Guardian Consent At (UTC)`, `Guardian Consent Version`, `Updated At (UTC)`.
   - `RateLimits`, columns A–C: `Key Digest`, `Window Started At (UTC)`, `Request Count`.

   If the existing `Registrations` tab has the earlier A–M headers, the API adds the four consent/audit headers in N–Q without changing existing rows.
4. Copy `.env.example` to the ignored `.env.local` for local testing, and set these values in Vercel Project Settings → Environment Variables for the environments you use:
   - `ADMIN_EMAIL` — the administrator's sign-in email.
   - `ADMIN_PASSWORD` — a strong, unique password of at least 12 characters. Store it as a Vercel secret; never put it in source code or chat.
   - `ADMIN_SESSION_SECRET` — a random secret of at least 32 characters used to sign administrator sessions.
   - `RATE_LIMIT_SECRET` — a different random secret of at least 32 characters used to hash client IP addresses.
   - `CRON_SECRET` — another random secret of at least 32 characters for the scheduled cleanup endpoint.
   - `PUBLIC_SITE_URL` — the official production origin, `https://glight-international-consult.vercel.app`.
   - `GOOGLE_SHEETS_SPREADSHEET_ID` — the ID from the spreadsheet URL.
   - `GOOGLE_SHEETS_SERVICE_ACCOUNT_EMAIL` — the service account email granted access to the spreadsheet.
   - `GOOGLE_SHEETS_PRIVATE_KEY` — the service account private key; server-side only.
   - `GOOGLE_SHEETS_RANGE` — `Registrations!A:Q`.
   - `GOOGLE_SHEETS_RATE_LIMIT_RANGE` — `RateLimits!A:C`.
   - `RESEND_API_KEY` — secret API key from Resend; server-side only.
   - `EMAIL_FROM` — sender address on a domain verified with Resend.
   - `REGISTRATION_NOTIFICATION_EMAIL` — the Glight inbox for new-registration alerts. The requested inbox is `glightinternationalconsult@gmail.com`.

   Generate unique secrets locally with Node.js, running the command separately for each secret:

   ```powershell
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```

   Never paste secrets into source files, issues or chat. The service-account key and administrator password belong only in ignored local environment settings and Vercel's server-side environment variables.

5. To carry over historical registrations, temporarily add the old `SUPABASE_URL` and `SUPABASE_SECRET_KEY` (or legacy `SUPABASE_SERVICE_ROLE_KEY`) to `.env.local`, alongside the Google Sheets variables. Run this one-time, idempotent migration from the repository root:

   ```powershell
   node scripts/migrate-supabase-to-sheets.js
   ```

   The migration copies rows by registration reference, preserves consent metadata, skips references already in the sheet, and does not delete or modify the source records. It prints counts only, not student details. Run it during a quiet/maintenance window and rerun it after the switch to catch any final records. Review the sheet and counts before removing the old Supabase variables or decommissioning the old project. The live website does not use Supabase after deployment.

6. In Resend, verify the domain used by `EMAIL_FROM`, then add the email settings to Vercel and `.env.local`. Until email is configured, registrations still save to Sheets and the form explicitly reports that automatic email is unavailable.

## Vercel deployment

1. Connect the existing GitHub repository to a Vercel project. Keep the framework preset as **Other** and do not configure a build command or output directory.
2. Add the Google Sheets, administrator, rate-limit, cron, site and email environment variables above. Vercel's `VERCEL_URL` is also allowed for preview deployments.
3. Deploy through Vercel. The root HTML files are served as static pages; files under `api/` are deployed as serverless functions. `vercel.json` adds security headers and a daily rate-limit cleanup cron.
4. In Vercel, verify that Cron Jobs are enabled for the project and that `CRON_SECRET` is present in the Production environment.
5. Test a registration and sign in at `admin.html`. Use the administrator email and password configured in Vercel.

For local function testing, use the Vercel CLI with the project's environment variables (`vercel dev`). A plain static server can preview the public pages but cannot submit registrations or access admin data.

## Verification

With Node.js 18 or newer, run the focused API and validation tests:

```powershell
node --test tests/registration.test.js
```

The tests use mocked Google Sheets and Resend responses. They do not require live credentials or create real student records.

## Contact

- WhatsApp: [07067426404](https://wa.me/2347067426404)
- Phone: [08025675876](tel:08025675876)
- Email: [glightinternationalconsult@gmail.com](mailto:glightinternationalconsult@gmail.com)
- Instagram: [@glight_tech](https://www.instagram.com/glight_tech/)
- Facebook: Glight Tech Mentor
