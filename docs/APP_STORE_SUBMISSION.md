# App Store Submission Checklist

A pre-flight list for every App Store submission of Show Picker Club. Signup is
open — a reviewer can create their own account with Sign in with Apple — but a
demo account with real data still makes the review go smoothly, and the
privacy-label mismatch still bites. Both are covered below.

The listing is **universal**: one bundle id covers iPhone + Mac (Catalyst) +
Apple TV (the watch app rides along with the iOS build), so one submission
reviews every surface — work the checklist for **iPhone/iPad, Mac, and Apple
TV**. That means **three archives** per submission: iOS, macOS (Mac Catalyst),
and tvOS.

Work top to bottom before you hit **Submit for Review**.

---

## 1. Give App Review a way in (Guideline 2.1(a) — App Completeness)

App Review signs in with **their own Apple ID**. Signup is open, so that now
creates a real account for them and satisfies 2.1(a) on its own — but a fresh
account has an empty library, so also provide the demo account below: it is
pre-populated, and it is what the Review notes point at.

- [ ] A throwaway **demo member** exists, with an email in `member_emails` and a
      little sample data on its lists so the app looks alive.
- [ ] Cloudflare Pages secrets are set on the `shows` project:
      ```bash
      printf "demo@example.com" | wrangler pages secret put DEMO_LOGIN_EMAIL   --project-name shows
      op read -n "op://Private/wcbxi3mv6wtygfusffcjrq6ifi/demo password" | wrangler pages secret put DEMO_LOGIN_CODE --project-name shows
      ```
      The code lives only in the 1Password item's **demo password** field
      (rotated 2026-11-12 after the old one sat in this public repo). `op read
      -n` adds no trailing newline, which is the same reason the email uses
      `printf`. A secret takes effect on the next deploy, so run **Deploy**
      from the Actions tab after changing it.
      - `DEMO_LOGIN_EMAIL` + `DEMO_LOGIN_CODE` → the email/code reviewer login
        (`functions/auth/login.js`).
      - The demo address never receives mail: `request-code` short-circuits it
        and the fixed code is what signs in, so `demo@example.com` is fine even
        though Resend refuses to deliver to it. (Before 2026-08 it didn't
        short-circuit, the refusal surfaced as "Couldn't send the code", and
        that rejected tvOS 1.2 — see `docs/ARCHITECTURE.md#demo-account`.)
      - There is no `DEMO_APPLE_FALLBACK` any more (removed 2026-08). Signup is
        open, so an unrecognized Apple ID becomes a real member instead of
        landing in the demo (`functions/auth/apple.js`).
- [ ] Redeploy so the secrets take effect, then **verify both paths yourself**:
      - Tap *Sign in with Apple* with a personal Apple ID that is not a member →
        you're asked for a name and a fresh account is created.
      - Enter the demo email + code on the login screen → the demo account.
- [ ] Repeat the email + code sign-in **on an Apple TV** (on-screen keyboard) —
      the reviewer exercises the tvOS half of the universal app the same way.
- [ ] Fill in **App Store Connect → App Review Information → Sign-In required**
      with the demo email + code (see Review Notes below).

## 2. Fix the privacy label (Guideline 5.1.2(i) — Data Use and Sharing)

The June 2026 rejection flagged that the App Store Connect privacy label said
the app collects **Name** and **uses it to track**, but the app never calls
AppTrackingTransparency. The app genuinely does **not** track (no ads, no data
brokers, no cross-app tracking — see `public/privacy.html`), so the label is
simply wrong. **Correct the label; do not add the ATT prompt.**

Requires the **Account Holder or Admin** role (that's you).

- [ ] App Store Connect → your app → **App Privacy**.
- [ ] Under **Tracking**, make sure **nothing** is marked "Used to Track You" —
      in particular **Name** must not be. Set tracking to **none**.
- [ ] Data you *do* collect — **Name, email address, phone number, user
      content** (show lists/notes) — is listed under "Data Linked to You",
      purpose App Functionality. This must match `public/privacy.html` and the
      `PrivacyInfo.xcprivacy` manifests in each target, which declare the same
      set. The violation is only the **tracking** flag.
- [ ] Confirm no build adds the `NSUserTrackingUsageDescription` key or calls
      `ATTrackingManager` (it shouldn't — there is no such code).
- [ ] `PrivacyInfo.xcprivacy` present in every target (iOS app, share
      extension, widget extension, watch app, tvOS app) — they declare
      UserDefaults required-reason use and "no tracking". Without them uploads
      draw an `ITMS-91053 Missing API declaration` warning.

## 3. Account deletion (Guideline 5.1.1(v))

Apps that create accounts must offer **in-app** account deletion. All three
account-creating clients have it — verify each before submitting:

- [ ] iOS: account menu → **Delete Account…** (`DeleteAccountView`).
- [ ] tvOS: Account tab → **Delete account…** (`DeleteAccountView`).
- [ ] Web: account panel → Delete account (`public/index.html`).

All ride the same two-step `/api/account-delete` (emailed code → immediate
hard delete). If review asks: deletion is self-service, immediate, and removes
the member row, emails, phones, Apple/Google links, sessions, and show data.

## 4. Reply to the open rejection (historical — only if resubmitting that version)

If you are responding to submission `2333ecb7-98e5-4b27-9df5-67321971226b`
rather than shipping a fresh build, reply to Apple's message in App Store
Connect so the reviewer knows what changed. (For a fresh 1.0.1+ submission,
skip this section.) Draft:

> Thank you for the review.
>
> **2.1(a) — Sign in with Apple:** Sign-up is open, so review can sign in with
> their own Apple ID and land in the app — just tap "Sign in with Apple" on the
> login screen and an account is created. A pre-populated demo email + one-time code is also provided in App
> Review Information if you prefer that route.
>
> **5.1.2(i) — Tracking:** The app does not track users — it uses no
> advertising, data brokers, or cross-app tracking. We have corrected the App
> Privacy information so that no data is marked as used to track. No
> AppTrackingTransparency prompt is required because the app does not track.

## 5. Review Notes to paste into App Store Connect

```
This is a TV-show tracking club with open sign-up.

To sign in, either:
  • Tap "Sign in with Apple" — you'll be asked for a name and a new
    account is created for you.
  • Or use the demo login on the same screen (a pre-populated account):
      Email: <DEMO_LOGIN_EMAIL>
      Code:  <DEMO_LOGIN_CODE>

The app does not track users: no advertising, data brokers, or cross-app
tracking, so no App Tracking Transparency prompt is presented.
```
(Fill in the real demo email/code — keep them out of git.)

## 5a. App Store Connect gotchas (hit during the July 2026 resubmission)

- [ ] **Demo secrets have no trailing newline** — set them with `printf`,
      never `echo`. `login.js` compares the code exactly, so a newline in
      `DEMO_LOGIN_CODE` makes every login fail. Secrets only take effect on
      the **next deployment** — redeploy after setting them
      (`wrangler pages deploy public --project-name=shows --branch=main
      --commit-dirty=true`, or re-run the deploy workflow).
- [ ] **App Privacy label**: every collected data type (Name, Email, Phone,
      Other User Content) reads *App Functionality* + *Linked to the user's
      identity*, nothing under tracking — identical to the
      `PrivacyInfo.xcprivacy` manifests. Edits sit as drafts: hit
      **Publish** or they don't count.
- [ ] **Apple TV privacy policy is pasted TEXT, not a URL** (tvOS has no
      browser). App Privacy → Privacy Policy → the Apple TV field wants the
      plain-text rendering of `public/privacy.html`. Blocks Add for Review
      if empty. **Because it is a paste, it does not track edits to the
      file** — re-paste whenever `public/privacy.html` has changed since the
      last submission. `git log -1 --format=%as public/privacy.html` gives
      the date it last changed; the policy's own "Last updated" line should
      match what you paste. Last re-pasted 2026-09-24 for 1.5 (the "AI apps
      you connect" section). Paste it from the clipboard (`pbcopy` a
      plain-text rendering, then Cmd-V): typed into the field key by key,
      4,000 characters times out.
- [ ] **Version Number field on each platform's version page** matches
      `MARKETING_VERSION` — a page created as 1.0 keeps saying 1.0 until
      edited, even with a 1.0.1 build attached.
- [ ] **Age-rating questionnaire updates** (e.g. the 2026 social-media
      questions) answered — for this app: no chat/messaging, no public UGC;
      lists and notes are visible only inside the private club.

## 6. Standard build hygiene

- [ ] Build/version number bumped and archived from a clean release build.
      `MARKETING_VERSION` must match across the iOS and tvOS targets (one
      universal listing). Three archives: iOS (Any iOS Device), macOS
      (Any Mac — Mac Catalyst, built from the iOS project so it shares the
      same version/build), and tvOS (Any tvOS Device).
- [ ] Launch on an **iPad** (Review used an iPad Air 11-inch / M3) — 2.1(a) was
      caught on iPad, so exercise the full flow there, not just iPhone.
- [ ] Launch on an **Apple TV** (device or simulator): sign in with the demo
      email + code, confirm Sign in with Apple presents (entitlement is set on
      both Debug and Release configs), and confirm Delete account is reachable.
- [ ] Export compliance: `ITSAppUsesNonExemptEncryption = NO` is set in both
      the iOS and tvOS build settings, so uploads shouldn't stall on the
      compliance prompt.
- [ ] Screenshots and metadata current — including the **Mac** and **Apple
      TV** screenshot sets on the same listing.
- [ ] **Do the screenshots still match the app?** Go through what this
      release changes on screen (navigation, headers, buttons, renamed
      screens) and compare it with every screenshot set on the listing and on
      the iPhone Duo custom product page (§6c). Retake any that are out of
      date *before* submitting. Apple only takes new listing screenshots with
      a new version, so if you miss them now they wait for the next release.
      (1.9.1 shipped the Search tab with the old Home header in its
      screenshots.)
- [ ] **What's New text** filled in from `docs/RELEASE_NOTES.md` (the
      *Unreleased* section). After the version ships, move that section under
      its version and date and open a fresh *Unreleased*.
- [ ] Verify the demo sign-in once on the **Mac** build too — Review opens
      every platform on the listing.

## 6b. What a Mac needs before it can ship at all

Learned the hard way on 1.4.2, the first release cut from a machine that had
never shipped. Both gaps look like the same "credentials" problem and are not.

**1. An App Store Connect API key, for `asc.mjs`.** App Store Connect → Users
and Access → Integrations → Team Keys → ＋. The `.p8` downloads **once** and
never again; lose it and the key is dead. It belongs at
`~/.appstoreconnect/private_keys/AuthKey_<KEY_ID>.p8` with the issuer UUID in
`~/.appstoreconnect/issuer_id` (write it with `printf`, not `echo` — a trailing
newline breaks the JWT). `asc.mjs` finds the key by reading that directory, so
one key needs no configuration; set `ASC_KEY_ID` only on a machine holding
several.

**Choose the App Manager role** for that key. Developer can upload a build but
cannot edit version metadata, which is exactly what `set-notes` and `attach`
do.

**2. A distribution certificate, which the key above cannot create.** This is
the part that surprises. `xcodebuild -exportArchive` fails on a fresh Mac with:

```
error: exportArchive Cloud signing permission error
error: exportArchive No signing certificate "iOS Distribution" found
```

Cloud signing needs an **Admin** key; App Manager is refused. Rather than
minting a second, more privileged key just to sign, **distribute through Xcode's
Organizer** — it signs with the Apple ID already logged into Xcode and creates
the certificate as part of the upload. Copy the archive into
`~/Library/Developer/Xcode/Archives/<YYYY-MM-DD>/` and it appears in Organizer
even when it was cut by `xcodebuild` somewhere else.

Afterwards the certificate lives on Apple's servers, not in the local keychain
(`security find-identity` still shows only the development identity). That is
cloud-managed signing working correctly, not a failed setup.

**So the split is:** archive and upload through Xcode, everything else —
status, What's New, attaching the build — through `asc.mjs`. A fully
command-line release would need an Admin key, and the certificate is the only
reason.

**Update, 1.5 (2026-09-24):** once that certificate exists, the upload no
longer needs Organizer. On PaddyMac (release Xcode 27) `xcodebuild archive
... -allowProvisioningUpdates` for all three, then `xcodebuild -exportArchive`
with an ExportOptions plist of `method = app-store-connect`, `destination =
upload`, `signingStyle = automatic`, `teamID = NQ6AJVVBBJ` uploaded all three
builds. It signs with the Apple ID logged into Xcode — pass no
`-authenticationKey`, which is what triggered the cloud-signing refusal.

## 6a. Run sheet: releasing from a second Mac

Written for 1.4.1, but the shape is every release. The development Mac
(PaddyMac) runs **Xcode beta**, which cannot be used for App Store archives —
so the archive is cut elsewhere and that machine needs nothing but a pull.

**Before you start, on the archiving Mac:** a release (non-beta) Xcode, signed
into the Apple ID with App Store Connect access for Show Picker Club, and a
clone of this repo.

**1. Get the code.**

```
cd <path-to>/Show-Picker-Club
git checkout main
git pull
```

**2. Confirm the version without opening Xcode.** Both must print `10` and `2`
respectively, and the stale-value check must print nothing:

```
grep -c "MARKETING_VERSION = 1.4.1;" ios/ShowPickerIOS.xcodeproj/project.pbxproj
grep -c "MARKETING_VERSION = 1.4.1;" tvos/ShowPickerTV.xcodeproj/project.pbxproj
```

**Do not bump the build number.** 1.4.1 / build 24 is already committed in both
projects. Build 24 was never uploaded to Apple, so the number is still free
even though several test builds have carried it.

**3. Open the workspace** — `ShowPickerClub.xcworkspace` at the repo root, not
either `.xcodeproj`. The workspace is what wires in the `ShowPickerCore`
package.

**4. Three archives**, per §6: iOS (Any iOS Device), macOS (Any Mac — Mac
Catalyst, from the iOS project so it shares the version and build), tvOS (Any
tvOS Device, `ShowPickerTV` scheme). Product → Archive each, then Distribute →
App Store Connect.

A `Stamp git commit` build phase runs during the archive and writes the commit
into Info.plist so the account menu can show it. It needs command-line `git`;
without it the value reads `unknown` and the app drops the suffix. Harmless
either way — it never fails the build.

**5. Check what already exists before creating anything.**

```
node scripts/asc.mjs status
```

That prints every editable version record with its attached build and the
length and SHA-256 of its What's New text. **Records for the new version may
already be there** — all three of 1.4.1's were, sitting in
`PREPARE_FOR_SUBMISSION`, so nothing needed creating.

If they're missing and nothing else is in flight, create all three with:

```
node scripts/asc.mjs create-version 1.6
```

It skips a platform that already has the version. While a release is in
flight on another platform, Apple refuses the create with *"You cannot create
a new version of the App in the current state"* (a throwaway version string
draws the same error — the block is the app's state, not the version number).
In that case create the others with `--platform`, leaving out the one still
in review (1.7: Mac 1.6 was in review, so
`create-version 1.7 --platform IOS,TV_OS`), or create the record **in the web
UI** with **＋ Version or Platform**.

`create-version` also sets the App Review demo account on every record of the
version, reading the email and code from 1Password at run time. A new record
can inherit the previous version's review information, and every record
before 2026-11 holds the rotated-out code. If a record was made in the web UI,
or the code changes mid-release, set it with:

```
node scripts/asc.mjs review-account 1.6
```

It reads each record back and says per platform whether it took; it never
prints the values.

**6. Set the What's New text with the tool, not by pasting three times.**
Extract the fenced block from the current version's section of
`docs/RELEASE_NOTES.md` into a file, then:

```
node scripts/asc.mjs set-notes 1.4.1 <file>
```

Add `--platform TV_OS` (or `IOS`, `MAC_OS`) to write one platform only, when
the platforms ship different features (1.6's Apple TV text leaves out the show
page details and Vibe, which tvOS doesn't have).

It refuses anything over Apple's 4,000 cap, writes every platform and locale,
then re-reads Apple and compares SHA-256 against the local file — which is
what actually guarantees the three are byte-identical instead of hoping three
pastes matched. 1.4.1's is 2,560 characters; 1.4 needed roughly 1,700 cut,
and that is worth checking before you paste rather than after.

**6a. Upload and attach.** Export each archive, then:

```
node scripts/asc.mjs upload "<path to .ipa or .pkg>"
node scripts/asc.mjs attach 1.4.1 24
```

`attach` matches each build to its own platform and skips a platform whose
build has not arrived yet, so it is safe to run early and again later.

**Validate before uploading.** On 1.8, Apple accepted the iPhone and Apple TV
uploads of build 36, then never processed them: no build appeared, the
reason went only to the account email, and the number 36 could not be used
again (build 37 went up instead). Export each archive to a file and run
`xcrun altool --validate-app -f <file> -t ios|appletvos|macos` with the same
API key first. It reports problems on screen, before the build number is
spent. `upload` then sends the validated file.

**Screenshots must reach COMPLETE.** `screenshots` waits about a minute per
file and now flags any file Apple hasn't finished processing. `submit
--confirm` refuses a version holding one (`ASSET_IN_POST_PROCESSING`). On
1.8 a whole batch sat unprocessed for over an hour, and rerunning
`screenshots … --replace` cleared it at once.
Uploads are sequential and a few minutes each; a build shows up at Apple
within a minute or two of its upload finishing, so a platform missing from
`status` usually means still-in-flight rather than failed.

**7. Work §6's hygiene list** — iPad and Apple TV launches, demo sign-in on
Mac, screenshots, export compliance — then submit.

Submitting no longer needs the browser:

```
node scripts/asc.mjs submit 1.6
node scripts/asc.mjs submit 1.6 --confirm
```

The first only checks: every platform in `PREPARE_FOR_SUBMISSION`, a build
attached, What's New filled in, a demo account set. The second sends each platform to App Review,
and refuses unless all of them pass. A platform already in review, or already
approved or on sale, is skipped rather than failed: platforms are reviewed
separately, so one can be live before the last is sent (Mac 1.8.1, 2026-11).
A rejected record still fails the check. Claude runs both: when the check passes
it sends the release without asking Patrick first (his call, 2026-11-12), then
says so. If the check fails, it reports what failed and doesn't submit.

**Pulling a version back.** To swap the build or text on a version that is
already waiting for review, run `node scripts/asc.mjs withdraw <v>` to see
what it would cancel, then `withdraw <v> --confirm`. The record goes back to
an editable state; upload the new build, `attach` it, and `submit` again. 1.9.2
went out as build 41 and was replaced by build 42 this way (2026-12-19). A
build number can be raised for one archive without editing the project, with
`CURRENT_PROJECT_VERSION=<n>` on the `xcodebuild archive` line — commit the
same number afterwards so the repo stays in step.

**8. After it ships:** move the version's section in `docs/RELEASE_NOTES.md`
under its release date and open a fresh *Unreleased*.

## 6c. Custom product pages

A custom product page is a second App Store page for the same app, with its own
screenshots and promotional text, reached only by its own `?ppid=` URL (ads, or
a link aimed at one audience). It needs no app release, but each version goes
through App Review on its own.

```bash
node scripts/asc.mjs custom-page 'iPhone Duo' promo.txt --set APP_IPHONE_DUO open.png folded.png --set APP_IPHONE_65 a.png --replace
```

Finds the page by name or creates it, writes the en-US promotional text (170
characters max) and fills each `--set`. A page whose last version was approved
gets a new one. Apple copies the last version's screenshot sets into the new
version, so `--replace` swaps out only the sets you pass. Sets you leave out
keep their screenshots.

`custom-page` doesn't send the page to review. Either use the web UI (the page →
**Add for Review**) or the API, which works too (done 2026-12-15):

1. Create a review submission: `POST /v1/reviewSubmissions` with
   `platform: IOS` and the app. Or reuse one that is still `READY_FOR_REVIEW`.
2. Add a `POST /v1/reviewSubmissionItems` whose `appCustomProductPageVersion`
   is the page version in `PREPARE_FOR_SUBMISSION`.
3. `PATCH /v1/reviewSubmissions/<id>` with `submitted: true`. The submission
   goes to `WAITING_FOR_REVIEW`.

Pages so far:

- **iPhone Duo** (created 2026-10-25, approved 2026-10-25): the three live
  Duo screenshots, unfolded first, then the regular iPhone 6.5" and iPad 13"
  sets. patrickturner.net's "Get it on iPhone Duo" button links it as
  `?ppid=fd9625f4-7b77-4bd9-b078-51926bbc5350`. Apple's approval email lists
  a different ID (`c35f0a0b-94f2-4867-acf6-ecb68b38cb07`, submission
  `662001da-…`), which is probably the page's *version* rather than the page.
  The `ppid` has to be the page's ID, so check it in App Store Connect if the
  link ever opens the default listing. On 2026-12-15 the Duo set was retaken
  for the Search tab (open on Slow Horses, folded Home in portrait and in
  landscape) and sent to review as version `4449115c-…`.

## 7. The marketing site's App Store link

The web member app was removed in 2026-08, so there is no longer a banner
riding on top of it — `showpicker.club` **is** the App Store pitch. Two things
still point at the listing, and both live in `public/index.html`:

- The **call-to-action button**, hard-coded to
  `https://apps.apple.com/app/id6780282764`. Its wording adapts per device
  (iPhone / iPad / Mac); the destination never does, because one universal
  listing covers iPhone, iPad, Mac and Apple TV.
- The native **Smart App Banner** via `<meta name="apple-itunes-app">`, which
  iPhone/iPad Safari renders as OPEN when the app is installed and GET when it
  isn't. This is the only "is it installed" signal a browser gets, and Apple
  renders it — there is no JS API for it, and the custom-URL-scheme probe trick
  fires an OS dialog and fails silently in Safari.

`public/app-banner.js` — the custom dismissible bar for Chrome/Firefox on Apple
hardware — came back with the member app in the 2026-08 restore. It promotes the
app *from inside* the web app, which is again where a browser member sits; the
marketing page at `/` needs no such bar, being the promotion already.

- [ ] If the listing is ever re-created under a new Apple ID (App Store
      Connect → the app → App Information → "Apple ID"), update **both** the
      CTA `href` and the `apple-itunes-app` meta tag in `public/index.html`
      (currently `6780282764`, the July 2026 listing).

