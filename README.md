# Returns

## Firebase

- Project ID: `returns-e8fce`
- Google account associated with the Firebase project: `testbaselreturn@gmail.com`
- System administrator (verified Google sign-in only): `baselghanem21@gmail.com`
- [Account administration](https://baselghanem.github.io/Return/Admin.html)
- [Returns workspace](https://baselghanem.github.io/Return/)

Enable Google Authentication, add `baselghanem.github.io` to Authorized domains, and publish [`firestore.rules`](firestore.rules). Then sign in to Admin.html using the administrator email and add each employee's Google email and role. Anonymous pilot accounts no longer have access under the new rules. Existing orders and stock remain unchanged. Firebase Auth creates a user identity on their first Google sign-in; application access is authorized by the `returnGoogleAccounts` allowlist.

Do not store passwords or service-account credentials in this repository.
