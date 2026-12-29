### Security

- The evidence that the hosted Hub's agents work from says what GitHub vouches
  for about each commenter: can write to the repository, is an installed app,
  is neither, or is not known. What cannot be read is "not known". The level
  helps the agent weigh a comment and grants nothing.
- Jig's own notes in that evidence have fields of their own. Until now some
  stood inside a comment, where any commenter could write the same words, or
  under an author named `jig`. **Consumer action:** none.
- Two of the dispatcher's requests to GitHub change: the query for review
  threads asks for more fields, and a follow-up reads an issue's comments with
  `per_page=50` (was 49). The dispatcher's own `gh-wrapper` check admits both.
  A wrapper that admits only the earlier forms refuses repair rounds with review
  threads and every follow-up of a GitHub issue. **Consumer action:** required
  at machine. If the host's `gh` is a wrapper with admission rules of its own,
  let it admit both requests, and update it together with the dispatcher.
