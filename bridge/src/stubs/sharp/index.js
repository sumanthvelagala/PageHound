// Stub for sharp - transforms.js uses it only for image pre-processing.
// PageHound only uses text feature-extraction so this code path is never hit.
function sharp() {
  const noop = () => ({ resize: noop, flatten: noop, toBuffer: async () => Buffer.alloc(0) });
  return noop();
}
sharp.versions = {};
export default sharp;
