/**
 * Preloaded into a cuddy the e2e tests run (e2e-helpers.ts setupE2E's
 * `lan`): its LAN address is CUDDY_TEST_LAN, through the same setLanAddress
 * seam the in-process tests use, so phone previews are on or off the same
 * way on any machine the suite runs on.
 */
import { setLanAddress } from "../src/core/previews";

const lan = process.env.CUDDY_TEST_LAN;
if (!lan) throw new Error("CUDDY_TEST_LAN must name the LAN address the e2e cuddy stands on.");
setLanAddress(lan);
