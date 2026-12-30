/**
 * The component name this copy of the plugin is installed as.
 *
 * A host can run the plugin twice (`openmax` and a second copy under another
 * component name). Whatever one copy owns on the shared host — Dashboard API
 * key names, the market data dir — is named after its component, so one copy
 * never rotates or revokes the other's (#529).
 *
 * The install directory `<...>/.claude/skills/<name>` comes first: it cannot be
 * inherited from a parent process, and CLIs run from an Agent session have no
 * ZYLOS_COMPONENT. Elsewhere (sandbox mount, checkout) ZYLOS_COMPONENT is
 * used, and `openmax` when neither gives a usable name.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_COMPONENT = 'openmax';
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const SKILL_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function componentName({ env = process.env, skillRoot = SKILL_ROOT } = {}) {
  const parent = path.dirname(skillRoot);
  const installed = path.basename(parent) === 'skills' && path.basename(path.dirname(parent)) === '.claude';
  const name = installed ? path.basename(skillRoot) : env.ZYLOS_COMPONENT;
  return NAME_RE.test(name || '') ? name : DEFAULT_COMPONENT;
}

export const COMPONENT_NAME = componentName();
