# Outstanding work

## Live shop and fulfilment

- [ ] Verify the destination and address on the first live order. Australia/AUD was selected during checkout, but the fulfilment draft showed a Cambridge, UK address. Confirm what was entered, saved and submitted before changing code.
- [ ] Confirm the live order's fulfilment and delivery status.
- [ ] Implement and test privacy-first deletion of customer names, email addresses and delivery addresses after delivery and the necessary support/returns period. Retain only the minimum records needed for accounting, tax, disputes and legal obligations.

## Repository and release process

- [ ] Document the roles of `server.js` and `server.mainnet.js`, and identify which is authoritative for deployment.
- [ ] Document a reproducible build process and whether generated browser bundles are expected to be committed.
- [ ] Map the standalone test scripts and their environment requirements; then replace the placeholder `npm test` script with a verified test command.
- [ ] Document the isolated test environment and safeguards preventing tests from using the live database or mainnet credentials.
- [ ] Establish and verify a backup and restore procedure, including an off-server backup.

## Later polish

- [ ] Review non-critical checkout and wallet user-experience improvements after core payment and fulfilment reliability work is complete.
