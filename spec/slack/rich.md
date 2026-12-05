# Rich Slack messages and built-in commands

Slack messages often carry structured Block Kit layouts, link unfurls, legacy
attachments, and file previews in addition to plain mrkdwn text, and the owner
can invoke standard user-scope slash commands from the composer. Every external
URL exposed on rich blocks, attachments, or files must use HTTPS with no
embedded credentials, and only known built-in user-scope slash commands execute.

## Story: Show rich Slack messages and run built-in workspace commands

> As the owner, I want rich Slack blocks, link unfurls, file previews, and
> built-in slash commands to render safely and execute only valid workspace
> operations.

### Only verified HTTPS links and images appear in rich Slack blocks, attachments, and files

Any link or image URL carried on a Block Kit element, message attachment, or
file preview is kept only when its scheme is HTTPS and it carries no embedded
userinfo credentials; HTTP, javascript, data, and credential-bearing URLs are
dropped before reaching the device.

```quint
type SlackLinkScheme = SlackHttpsLink | SlackHttpLink | SlackUnsafeLink

pure val schemeValues = Set(SlackHttpsLink, SlackHttpLink, SlackUnsafeLink)

pure def slackRichUrlAllowed(scheme: SlackLinkScheme, hasCredentials: bool): bool =
  scheme == SlackHttpsLink and not(hasCredentials)

pure def lawSlackRichUrlsRequireHttpsWithoutCredentials(scheme: SlackLinkScheme, hasCredentials: bool): bool =
  slackRichUrlAllowed(scheme, hasCredentials) implies (scheme == SlackHttpsLink and not(hasCredentials))
```

### Only built-in user-scope slash commands execute, and commands that take text require non-empty input

The built-in commands `/me`, `/shrug`, `/topic`, `/leave`, `/mute`, and
`/unmute` map to their existing user-scope workspace operations. Unknown
commands, calls without a channel, and `/me`, `/shrug`, or `/topic` calls
without text are refused before calling Slack.

```quint
type SlackSlashCommand =
  | SlackCmdMe
  | SlackCmdShrug
  | SlackCmdTopic
  | SlackCmdLeave
  | SlackCmdMute
  | SlackCmdUnmute
  | SlackCmdUnknown

type SlackCommandEffect =
  | SlackCommandPosts
  | SlackCommandUpdatesTopic
  | SlackCommandLeaves
  | SlackCommandTogglesMute
  | SlackCommandRefused

pure val commandValues = Set(SlackCmdMe, SlackCmdShrug, SlackCmdTopic, SlackCmdLeave, SlackCmdMute, SlackCmdUnmute, SlackCmdUnknown)

pure def slackCommandNeedsText(command: SlackSlashCommand): bool =
  command == SlackCmdMe or command == SlackCmdShrug or command == SlackCmdTopic

pure def slackCommandAllowed(command: SlackSlashCommand, hasChannel: bool, hasText: bool): bool =
  hasChannel and command != SlackCmdUnknown and (not(slackCommandNeedsText(command)) or hasText)

pure def slackCommandOutcome(command: SlackSlashCommand, hasChannel: bool, hasText: bool): SlackCommandEffect =
  if (not(slackCommandAllowed(command, hasChannel, hasText))) SlackCommandRefused
  else match command {
    | SlackCmdMe => SlackCommandPosts
    | SlackCmdShrug => SlackCommandPosts
    | SlackCmdTopic => SlackCommandUpdatesTopic
    | SlackCmdLeave => SlackCommandLeaves
    | SlackCmdMute => SlackCommandTogglesMute
    | SlackCmdUnmute => SlackCommandTogglesMute
    | SlackCmdUnknown => SlackCommandRefused
  }

pure def lawSlackUnknownOrEmptyCommandsAreRefused(command: SlackSlashCommand, hasChannel: bool, hasText: bool): bool =
  (not(hasChannel) or command == SlackCmdUnknown or (slackCommandNeedsText(command) and not(hasText)))
    implies slackCommandOutcome(command, hasChannel, hasText) == SlackCommandRefused
```
