function parseIdSet(value) {
  return new Set(
    String(value || "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );
}

export function resolvePermissions(
  userId,
  memberRoleIds = [],
  env = process.env,
) {
  const permissions = new Set();
  const normalizedUserId = String(userId || "").trim();
  const roleIds = new Set(
    (Array.isArray(memberRoleIds) ? memberRoleIds : [])
      .map((id) => String(id || "").trim())
      .filter(Boolean),
  );

  const hasAnyRole = (allowedRoleIds) =>
    [...allowedRoleIds].some((roleId) => roleIds.has(roleId));

  const ownerIds = parseIdSet(env.GUILD_OWNER_DISCORD_IDS);
  const siteAdminRoleIds = parseIdSet(env.DISCORD_SITE_ADMIN_ROLE_IDS);
  const questEditorRoleIds = parseIdSet(
    env.DISCORD_QUEST_EDITOR_ROLE_IDS,
  );
  const rewardPolicyRoleIds = parseIdSet(
    env.DISCORD_REWARD_POLICY_ROLE_IDS,
  );

  const isOwner = ownerIds.has(normalizedUserId);
  const isSiteAdmin = hasAnyRole(siteAdminRoleIds);
  const canEditQuests = hasAnyRole(questEditorRoleIds);
  const canEditRewardPolicy = hasAnyRole(rewardPolicyRoleIds);

  if (isOwner || isSiteAdmin) {
    permissions.add("site.admin");
    permissions.add("quests.edit");
  }

  if (canEditQuests) {
    permissions.add("quests.edit");
  }

  if (isOwner || canEditRewardPolicy) {
    permissions.add("rewards.policy.edit");
  }

  return [...permissions];
}
