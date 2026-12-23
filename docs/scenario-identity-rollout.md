# Scenario identity-guard rollout

**Do not deploy the current work-in-progress.** The server rejects scenario and user-data requests without the expected-user header; not all clients have been integrated and verified yet.

For a completed release, coordinate every application server instance and every client version. An older server may ignore the precondition, so do not rely on the guard while any old instance can receive requests. Old browser tabs do not send the header and will fail against upgraded servers; notify users to save/export unsaved work before reloading and upgrade or reload all tabs. Prevent old clients from issuing writes during transition, and verify all instances and clients are on the compatible release before restoring access. Rolling back servers removes this protection; pause writes until a compatible safe configuration is restored.

Withdrawal's client-side identity generation only catches session changes observed by the hook. A cookie can change in another tab before the session update is observed, or between the last identity check and the sign-out request; the existing client guard cannot atomically bind sign-out to the original session. Avoid claiming protection from that unobserved-cookie race; closing it requires a session-bound sign-out protocol.
