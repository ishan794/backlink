---
name: map-site-form
description: Map a backlink website's listing / free-ad form so the TenderHub engine can fill it - inspect the form from the VPS, write the field mapping, run a test fill and check the screenshot. Use when a site has no form mapping yet, a site changed its form, or a test run reported missing fields.
---

# Map a website's listing form

1. `backlinks_get_site`: check the site's URL, sign-up URL, whether backlinks are allowed, and its notes.
2. `backlinks_inspect_form` on the page with the listing or ad form. Reading:
   - **Challenge:** if it reports one (`cloudflare_challenge`, CAPTCHA), stop and tell the user. Never bypass it.
   - **Login form:** if the listing form sits behind a login, the site needs an account first (`backlinks_auto_sign_in`).
3. Write the mapping with `backlinks_set_form_mapping`:
   - **Text:** business name → `"=TenderHub.lk"`; description → `description`; website field → `url` (the tracked tenderhub.lk link).
   - **Email and password:** email → `account.email`. Password and confirm-password → `account.password`, which the engine types only into real password inputs.
   - **Phone, address, city:** `profile.phone`, `profile.address`, `profile.city`. If those aren't in the credential's profile, the test run says so. Ask the user to add them in the admin panel's Account identity form. Never make them up.
   - **Dropdowns:** put them in `fields`; the value is matched to the option label.
   - **Search or picker widgets** (category pickers): use `steps`, e.g. `{"action":"type","selector":"#cat-search","value":"=online media"}`, then `{"action":"click","selector":"#cat-options div:has-text('Online media & blog')"}`. Pick the category that honestly fits: TenderHub is an online tender information service.
   - **Checkboxes:** terms and "I am authorised to list this business" go in `check`.
   - **Images:** image inputs go in `file_selector` (the poster is uploaded there).
   - **Sign-up in the form:** set `creates_account: true` when the form also creates the account.
   - **Content limits:** set them from the form (`max_description`, `format: "plain"`) and choose `poster_format`: landscape for cover photos, square for logos and ad images.
4. Ask staff to confirm the site allows browser automation and enable it in the admin panel. The test worker uses the same permission and content approval gates as the live worker.
5. Test it:
   1. `backlinks_generate_content` for the site. A person approves it in the panel.
   2. `backlinks_queue_test_publish`, then `backlinks_run_worker`.
   3. `backlinks_view_run_screenshot`.
   4. Fix any field that is empty or wrong, and repeat.
6. Report the dry-run result and whether the site's configuration is ready for the schedule.
