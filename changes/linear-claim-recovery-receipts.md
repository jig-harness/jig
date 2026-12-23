### Fixed

- Recovering an interrupted Linear pickup keeps a person's state or assignee change, also when it matches what the claim asked for, and still takes back the claim's own write when Linear's answer to it was lost. The host saves what each claim write asks for before it sends it, and on recovery reads the issue's history to see who made the change; when the history cannot tell, the claim stays and the host logs `claim-left`.
