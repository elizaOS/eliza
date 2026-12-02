# Local inference

`@elizaos/plugin-local-inference` runs models on the device the agent runs
on: it downloads curated models, installs and activates one, serves text
generation and embeddings from it, speaks replies through the device's
audio output, and keeps the privacy of the transcripts it records.

Microphone capture and the live transcription session belong to the
device's voice path ([voice capture](../agent/voice/clientAudio.md)); this package receives what
that path captured. The agent host's model settings
([agent models](../agent/models/binding.md)) read the installed and active
models from here.

| Area | Specification |
| --- | --- |
| Downloading, installing, assigning and activating models | [Models](./models.md) |
| Text generation and embeddings | [Text and embeddings](./textAndEmbeddings.md) |
| Speaking replies on the device | [Speech output](./speechOutput.md) |
| Choosing the route a reply is heard on, and falling back to the device | [Speech route](./speechRoute.md) |
| Consent, redaction and sharing of transcripts | [Transcript privacy](./transcriptPrivacy.md) |

## On the device's screen

The device's voice controls: a spoken conversation with the agent, dictation
into a field, reading aloud and the wake listener's status, with where speech
goes. `@elizaos/plugin-local-inference-client` exports their machines and the
shell that carries them.

| Area | Specification |
| --- | --- |
| Talking with the agent and dictating, sharing the one microphone | [Voice](./screen/index.md) |
| The recorder that turns speech into text the owner edits | [Dictation](./screen/dictation.md) |
| Where the owner's speech is heard and spoken, and the disclosure before it leaves the device | [Where speech goes](./screen/route.md) |
| Reading a message, a note or a page aloud | [Speech out loud](./screen/output.md) |
| The wake listener's status, pause and turn-off | [The listener](./screen/listener.md) |
