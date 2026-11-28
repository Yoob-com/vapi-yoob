# vapi-yoob

Use [Yoob](https://yoob.com) speech-to-text and expressive text-to-speech in [Vapi](https://vapi.ai) assistants.

A small bridge you host. It speaks Vapi's [custom transcriber](https://docs.vapi.ai/customization/custom-transcriber) and [custom voice](https://docs.vapi.ai/customization/custom-tts) protocols on one side and the Yoob API on the other.

- `wss://<host>/transcriber`: call audio in, partial and final transcripts out (`yoob-asr-turbo-v1` by default, or `yoob-asr-pro-v1`). Only the caller's channel is transcribed.
- `https://<host>/tts`: text in, raw 16-bit PCM out at the rate Vapi asks for. Inline tags such as `[laughing]` or `[whisper] ... [/whisper]` are performed, not read out.
- `GET /health`

## Run

```bash
npm install
npm start          # listens on :8080
```

or with Docker:

```bash
docker build -t vapi-yoob .
docker run -p 8080:8080 vapi-yoob
```

Put it behind HTTPS (Vapi needs `wss://` and `https://` URLs).

## Keys

Pick one:

- **Pass-through (default).** Create a Vapi [custom credential](https://docs.vapi.ai/server-url/server-authentication) of type bearer token holding your Yoob API key ([app.yoob.com](https://app.yoob.com)). Vapi sends it on every request, and the bridge uses it for Yoob. The bridge stores no key.
- **Server key.** Set `YOOB_API_KEY` on the bridge and `BRIDGE_SECRET` to a random string. Vapi then authenticates with `BRIDGE_SECRET`, as a bearer credential or as the server `secret` (sent as `X-VAPI-SECRET`).

## Configure your Vapi assistant

```json
{
  "transcriber": {
    "provider": "custom-transcriber",
    "server": {
      "url": "wss://your-bridge.example.com/transcriber?model=yoob-asr-turbo-v1&language=en",
      "credentialId": "<your Vapi credential id>"
    }
  },
  "voice": {
    "provider": "custom-voice",
    "server": {
      "url": "https://your-bridge.example.com/tts?voice=w1243",
      "credentialId": "<your Vapi credential id>"
    }
  }
}
```

URL parameters:

| Endpoint | Parameter | Default | |
|---|---|---|---|
| `/transcriber` | `model` | `yoob-asr-turbo-v1` | or `yoob-asr-pro-v1` |
| `/transcriber` | `language` | detected | a code such as `en`, `de`, `he` |
| `/tts` | `voice` | `w1243` | any id from `GET https://tts-api.yoob.com/v1/voices`, including your cloned voices |
| `/tts` | `quality` | `fast` | `fast` (quicker first sound) or `best` |

The same defaults can be set with `YOOB_STT_MODEL`, `YOOB_LANGUAGE`, `YOOB_VOICE` and `YOOB_TTS_QUALITY`. `YOOB_BASE_URL` defaults to `https://tts-api.yoob.com/v1`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| The assistant transcribes itself | Make sure Vapi sends stereo (the default); the bridge keeps channel 0 only |
| Audio plays at the wrong speed | Use a Vapi sample rate of 8000, 16000, 22050, 24000 or 44100; the bridge resamples to it |
| Voice edits don't take effect | Vapi caches custom-voice audio. Set `"cachingEnabled": false` on the `voice` object while testing |
| The socket closes at once with code 1008 | No key reached the bridge: check the Vapi credential, or `BRIDGE_SECRET` |

## Tests

```bash
npm test                     # offline: fake Yoob API and fake Vapi client
YOOB_API_KEY=... npm test    # plus a live round trip (speak, then transcribe)
```

## License

MIT
