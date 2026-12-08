import type { MeResponse } from '@agenthub/shared';
import { C, type WsMemberDoc } from '../db/model';
import type { Reader } from '../db/store';

/** Workspaces (e papel) de um usuário. A consulta parte sempre de workspace_members.userId. */
export async function loadMemberships(
  db: Reader,
  userId: string,
): Promise<MeResponse['memberships']> {
  const rows = await db.query<WsMemberDoc>(C.wsMembers, { where: [['userId', '==', userId]] });
  return rows
    .sort(
      (a, b) =>
        a.workspaceCreatedAt - b.workspaceCreatedAt || (a.workspaceId < b.workspaceId ? -1 : 1),
    )
    .map((m) => ({
      organizationId: m.organizationId,
      organizationName: m.organizationName,
      organizationKind: m.organizationKind,
      workspaceId: m.workspaceId,
      workspaceName: m.workspaceName,
      role: m.role,
    }));
}
