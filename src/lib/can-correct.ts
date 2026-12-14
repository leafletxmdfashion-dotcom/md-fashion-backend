import type { Permission } from "../modules/permissions/permission.types";
import type { AuthContext } from "../modules/sessions/session.types";

/**
 * Who may edit or delete an entry: anyone holding the area's Edit & delete permission, or the person
 * who entered it when they hold "Fix own entries any day" (corrections.self). Money entries
 * (payments, advances) never pass on corrections.self. Closed seasons are refused by the database.
 */
export function canCorrect(
  actor: AuthContext,
  permission: Permission,
  entry: { createdById: string },
  options: { money?: boolean } = {},
): boolean {
  const held = actor.user.permissions;

  if (held.has(permission)) return true;

  return !options.money && held.has("corrections.self") && entry.createdById === actor.user.id;
}
