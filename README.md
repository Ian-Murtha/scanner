# PM Work Order Tracker

Scan equipment control-number barcodes on your phone to mark each month's PM
work orders **found**, then close them out on your PC by tapping each WO # to
copy it. Phone and PC stay in sync through Supabase. No photos are taken or
stored.

**How a work order moves:** Open → **Found** (scanned on the phone) →
**Closed** (entered in the work order system, ticked on the PC). Units that
are never found are closed at month end from the *Not found* list.

---

## One-time setup (about 10 minutes)

### 1. Supabase: create the tables
1. Open your Supabase project → **SQL Editor** → **New query**.
2. Paste in all of `supabase_setup.sql` and click **Run**.

This creates the `months` and `work_orders` tables and locks them so only
your signed-in account can read or change them.

### 2. Supabase: create your login
1. **Authentication → Users → Add user → Create new user**. Enter your
   email and the password you'll sign in with, and tick **Auto Confirm User**.
2. **Authentication → Sign In / Providers**: make sure **Email** is enabled,
   then turn **off** "Allow new users to sign up". Only you can log in.

You sign in on each device with that email and password. The app stays
signed in until you choose **☰ → Sign out**.

**Forgot the password?** In the SQL Editor, run (with your email and a new
password):
```sql
update auth.users set encrypted_password = crypt('NEW-PASSWORD', gen_salt('bf'))
where email = 'you@example.com';
```

### 3. Connect the app
**Project Settings → API** (or the **Connect** button): copy the
**Project URL** and the **anon / public** key into `config.js`. Never use
the `service_role` / secret key.

### 4. GitHub Pages
Repo **Settings → Pages → Deploy from a branch → `main` / (root)**. The site
appears at `https://<your-username>.github.io/scanner/`.

Don't commit the monthly spreadsheets to this repo (a free Pages repo is
public). `.gitignore` already excludes `.xlsx` files. You load them through
the app instead, which stores them only in your Supabase project.

---

## Monthly use

1. **On the PC**, open the site and sign in. **☰ → Import a new month's
   list**, pick the .xlsx, and confirm the name (e.g. `DEC 2026`).
   The file name doesn't matter, but the **first row** must hold the column
   headings, including *Work Order #* and *Control #*.
2. **On the phone**, open the site (tip: Chrome menu → *Add to Home
   screen*). The month's list appears automatically.
3. **Scan tab → Start scanning.** Put the barcode inside the white box.
   - Green ✓ and a high beep: found (every WO for that unit is marked).
   - Blue: already found.
   - Yellow and a low beep: not on this month's list. The value read is shown.
   - Use 🔦 for dark spots and the slider to zoom instead of moving closer.
   - Barcode won't read? Type part of the control # in **Search** and tap
     **Found**.
4. **List tab** shows Remaining / Found by department, with counts.
5. **Close out tab (on the PC):** tap a WO # to copy it, paste it into the
   work order system, tap **✓ Closed**. The next WO gets the focus. At month
   end, open **Not found** and close those the same way.
6. **Someone else closed some of your WOs?** Export a current list of your
   still-open WOs, select the month, and choose **☰ → Update this month from
   open-WO list**. Only a *Work Order #* column in the first row is needed.
   Before changing anything, the app shows a summary of what will happen:
   - WOs on the month's list but missing from the file are marked
     **closed by others**.
   - WOs in the file that aren't on the list yet are added.
   - Your found marks and your own closes are kept.

   The file must cover **all** your PMs for the month. A file filtered to one
   department would make the rest look closed. The summary warns you if more
   than half your open WOs would be closed.

**Updates:** when a new version is published, a banner says
*New version … available*. Tap **Update now**. The version number is at the
bottom of the page.

**No signal?** Scans and ticks are saved on the device and sync when you're
back online (the top bar shows how many are waiting).

## Files
- `index.html`, `style.css`, `app.js` – the app
- `config.js` – your Supabase URL and public key
- `supabase_setup.sql` – database setup
- `sw.js`, `manifest.webmanifest`, `icons/` – offline support and home-screen icon
- `lib/` – bundled libraries (Supabase client, .xlsx reader); licenses in `lib/LICENSES.txt`
