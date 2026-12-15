// AlertGods signals - DAX measures
// Load signals_November_powerbi.csv as table "signals", then create a blank
// table called _Measures and add each of these as a New measure.


// AlertGods — futures signal results (DAX measures)
// Table name: signal_results  (load analysis/signal_results.csv, or the CSV
// from /api/admin/export-results). Create a blank table named _Measures and
// add each of these as a New measure.

// Admin-only: grant Pro access (Discord + dashboard) without going through
// Stripe checkout — for yourself, testers, or anyone you want to comp.
// Requires an admin session (from the /admin page) or the x-admin-key header:
//   curl -X POST https://<your-railway-app>.up.railway.app/api/admin/add-pro \
//     -H "Content-Type: application/json" -H "x-admin-key: <your ADMIN_KEY>" \
//     -d '{"email":"you@example.com"}'