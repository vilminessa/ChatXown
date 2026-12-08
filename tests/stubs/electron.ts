// Minimal electron stand-in for tests that exercise main-process logic without a GUI.
// Only the surface actually imported by the module under test is provided.
export const app = {
  getPath: (): string => ''
}
