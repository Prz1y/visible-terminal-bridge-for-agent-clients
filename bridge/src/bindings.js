import path from 'node:path';
import * as z from 'zod/v4';
import { requireValue } from './errors.js';
import { contract, uuid } from './protocol.js';

// A durable operator decision and the current instance's pointer. Never
// persist a bearer, lease, mutable session membership or a credential path.
const binding = z.strictObject({
  version: z.literal(1), bindingId: uuid, runtimeId: z.string(),
  brokerInstanceId: uuid, principalId: uuid,
  policy: contract.grant.params.omit({ managed: true }),
});

export function bindingFile(directory, id) {
  return path.join(directory, 'binding-' + id + '.json');
}

export function isBindingFile(file) {
  const match = /^binding-(.+)\.json$/i.exec(path.basename(file));
  return Boolean(match && uuid.safeParse(match[1]).success);
}

export function validateBinding(directory, file, value, runtimeId) {
  requireValue(binding.safeParse(value).success && value.runtimeId === runtimeId &&
    path.relative(bindingFile(directory, value.bindingId), file) === '',
  'INVALID_BINDING', 'Expected a private managed binding for this runtime.');
  return value;
}
