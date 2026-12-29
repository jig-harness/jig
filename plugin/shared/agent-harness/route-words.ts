/** The words a pass's route takes in a harness's own grammar: its model, then its effort, each only when set. */
export function routeWords(
  request: { model?: string | null; effort?: string | null },
  model: (value: string) => string[],
  effort: (value: string) => string[],
): string[] {
  return [
    ...(request.model == null ? [] : model(request.model)),
    ...(request.effort == null ? [] : effort(request.effort)),
  ];
}

/** A skill's invocation (`/jig:drive-pr 7`) as a prompt that names the skill, for a harness that runs a skill the prompt names rather than its slash command. */
export function namedSkillPrompt(invocation: string): string {
  const skill = /^\/(\S+)/.exec(invocation)?.[1] ?? invocation;
  return `Use the ${skill} skill: ${invocation}`;
}
