import * as z from 'zod/v4';
import { contract, envelope, event, failure, requestId } from './protocol.js';

// One portable JSON Schema. Select a success definition by the original request ID.
const registry = z.registry();
registry.add(event, { id: 'event' }).add(failure, { id: 'error' });
for (const [name, { params, result }] of Object.entries(contract)) {
  registry.add(envelope.extend({ method: z.literal(name), params }), { id: 'request.' + name });
  registry.add(z.strictObject({ id: requestId, result }), { id: 'success.' + name });
}
const { schemas } = z.toJSONSchema(registry, { uri: name => '#/$defs/' + name });
for (const schema of Object.values(schemas)) {
  delete schema.$schema;
  delete schema.$id;
}
console.log(JSON.stringify({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $defs: schemas,
  anyOf: Object.keys(schemas).map(key => ({ $ref: '#/$defs/' + key })),
}, null, 2));
