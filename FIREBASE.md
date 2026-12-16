# Firebase setup for shared returns

The default entry is the existing browser-only preview. Select **مزامنة Firebase** on the sign-in page to open a provisioned device's shared workspace. Browser-only orders never migrate to Firebase automatically.

## Configure the Firebase project

Use a Firebase operator with project deployment and Firestore permissions. Check the project's currently deployed rules before replacing them. Merge the return collection matches if the same database already serves other applications.

1. Provision Cloud Firestore and enable the Anonymous provider for the passwordless pilot. Make Cloud Functions deployment available on the project. Configure an approved application origin for the web SDK where applicable.
2. Install the dependencies with `npm install --prefix functions` and deploy from the repository root using `firebase deploy --project returns-e8fce --only functions:returnsSession,functions:returnsSubmit,functions:returnsDecide,firestore:rules`.
3. Generate the trusted catalog from the approved Excel files and load it with Admin SDK credentials. Run the import before opening the pilot and rerun it when the sales workbooks change. The catalog import sets sales capacities and never writes the reservation or request collections.
   - `python tools/export-catalog.py Mapping.xlsx Batches/*_Sales.xlsx --output /tmp/returns-catalog.ndjson`
   - `node functions/setup.cjs catalog returns-e8fce /tmp/returns-catalog.ndjson`
4. On each test device open **مزامنة Firebase** and copy its device ID. A project operator activates each ID with `node functions/setup.cjs device returns-e8fce DEVICE_ID ROLE "NAME"`. Use `rep` with the exact name in the sales workbook, `supervisor` with the exact name in Mapping, or `head`, `manager` or `finance` for the review devices. Devices do not assign themselves roles. An operator can deactivate a device by setting `active` to false in its `returnPilotDevices` record.

The Firestore catalog begins with zero returns. Each submission reserves inventory in the same transaction as the request creation. Rejection releases its reservation. Approval retains the consumed stock. Revising an order replaces its previous quantity in the reservation ledger. Only the trusted functions write requests and reservations.

## Verify

Run the independent-client transaction tests with `node --test functions/workflow.test.cjs`.

For an end-to-end test against Firebase emulators, install the Firebase CLI, then run:

```sh
firebase emulators:exec --project demo-returns --only auth,firestore,functions \
  'FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node --test functions/firebase-emulator.test.cjs'
```

For a live pilot, open the shared workspace on a representative device and an independent orders-head device. Submit from the first, verify it appears on the second, then reject or forward it on the second and confirm the status changes on the first. Use a test project or an agreed pilot stock scope to avoid affecting operational records.
