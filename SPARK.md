# Spark pilot (no Cloud Functions)

This is the passwordless pilot; end-user permanent accounts remain deferred. The web client uses Firestore transactions. No live requests or balances are imported. Existing V1 collections stay separate.

1. In Firebase Console create Cloud Firestore if it does not exist. Enable Authentication > Sign-in method > Anonymous. Use the owner account listed in README.
2. Review the currently deployed Firestore rules before replacing them. The repository's firestore.rules contains the Spark rules as well as the original V1 rules. If other applications use the database, merge only the Spark rules rather than removing their existing permissions. Compile and publish only after verifying the rules in an isolated project/emulator.
3. From a Google Cloud Shell authenticated as a project operator, clone the repo. Install Python openpyxl and the Admin SDK dependencies:
   ```sh
   git clone https://github.com/BaselGhanem/Return.git
   cd Return
   python3 -m pip install --user openpyxl
   npm install --prefix functions
   python3 tools/export-catalog.py Mapping.xlsx Batches/*_Sales.xlsx --output /tmp/returns-catalog.ndjson
   node functions/setup-spark.cjs returns-e8fce /tmp/returns-catalog.ndjson --apply
   ```
   Do not run the catalog import in production before the isolated test and owner approval. The import creates one trusted document per pharmacy, preserving all existing used quantities on subsequent updates. New years require rerunning the catalog import. The website reads GitHub files directly but cannot trust browser-provided capacities for authorization.
4. Open the site, choose Firebase sync, and copy the anonymous device ID. In Firestore Console create a document in returnPilotDevices with the ID exactly equal to the copied ID; fields:
   - active: boolean true
   - role: string rep or head or supervisor or manager or finance
   - displayName: string (user name)
   - representativeName: string (exact representative name in Excel, rep only)
   - supervisorName: string (exact supervisor name in Mapping.xlsx, supervisor only)
   Devices cannot assign their own roles.
5. For isolated testing use a separate Firebase test project or a synthetic pharmacy/catalog. Submit 10 distinct batches at most per order, run two independent browser profiles, verify shared availability, try exceeding the balance, reject and check release; approve another order through the market manager (finance is read-only) and check the reservation persists. Never test with a real pharmacy unless user approves a pilot stock scope.

The 10-batch limit is a conservative bound for rule evaluation. The system rejects extra lines rather than silently dropping them. No Cloud Functions deployment is required.

## Live workflow rules (v2)
Representatives read their own orders, supervisors read their team's orders in every status, and head/market manager/finance read all orders. Finance cannot write. The market manager gives final approval (status 6); legacy status 3 can be finalized by that manager. Head, supervisor and manager can save quantity changes while the order awaits their own decision, atomically updating the reservation. New lines contain paid, bonus and quantity (sum); the combined total is checked against stock capacity. A manager may allocate an already-approved legacy line manually into paid and bonus without changing its approved total or reserved stock. No catalog reimport or data rewrite is needed. The local UI test has run; actual Firebase rules compilation and real two-session testing remain required before operational use.
