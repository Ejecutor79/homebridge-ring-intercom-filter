/*
 * homebridge-ring-intercom-filter - entry point.
 *
 * ring-client-api 14.3.0 pins @eneris/push-receiver 4.3.0, which cannot decrypt the
 * Ring push notifications ("Public key is not valid for specified curve", dgreif/ring#1877),
 * so no ding ever reaches Homebridge. npm "overrides" are ignored when a plugin is installed
 * as a dependency, so this resolve hook makes every import of @eneris/push-receiver load
 * the fixed 4.4.0 that this plugin depends on. It only touches that one package name.
 */
import { registerHooks } from 'node:module';

const PUSH = '@eneris/push-receiver';
export const pushFixAttivo = typeof registerHooks === 'function';
if (pushFixAttivo) {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === PUSH || specifier.startsWith(`${PUSH}/`)) {
        return nextResolve(specifier, { ...context, parentURL: import.meta.url });
      }
      return nextResolve(specifier, context);
    },
  });
}

const piattaforma = await import('./platform.js');
export const { RingIntercomFilterPlatform, parseSignalStats, decidi } = piattaforma;
export default piattaforma.default;
