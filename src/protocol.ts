/**
 * Protocol identifier for the Copperhead CLI-to-consumer boundary (Issue #258).
 * Breaking wire or semantic changes increment the protocol major.
 * Additive enhancements retain the major version.
 *
 * Lives in its own dependency-free module so both the capability handshake and
 * the MCP surface table can import it without importing each other.
 */
export const COPPERHEAD_RUN_PROTOCOL = 'copperhead-run/1';

/**
 * The protocol major version supported by this build of Copperhead.
 */
export const SUPPORTED_PROTOCOL_MAJOR = 1;
