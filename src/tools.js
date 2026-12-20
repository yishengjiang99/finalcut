import { CAPTION_STYLE_GUIDANCE } from './lyricShared.js';
import { effectTools } from './effects/effectTools.js';
import { EFFECT_INDEX_PROMPT } from './effects/effectModel.js';
import { runEditPlanTool } from './editPlan.js';
export const tools = [
  {
    type: 'function',
    function: {
      name: 'resize_video',
      description: 'Resize the video or photo to the specified width and height. This filter scales the frame dimensions. Works on photos (jpg/png/webp/heic) as well as videos.',
      parameters: {
        type: 'object',
        properties: {
          width: { type: 'integer', description: 'The new width in pixels. Must be a positive even number for most codecs.' },
          height: { type: 'integer', description: 'The new height in pixels. Must be a positive even number for most codecs. Use -1 to auto-scale based on width.' }
        },
        required: ['width', 'height']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'crop_video',
      description: 'Crop a region of the video or photo starting from the specified top-left corner with given width and height. Useful for removing borders or focusing on a part of the frame. Works on photos (jpg/png/webp/heic) as well as videos.',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'integer', description: 'The x-coordinate of the top-left corner of the crop area.' },
          y: { type: 'integer', description: 'The y-coordinate of the top-left corner of the crop area.' },
          width: { type: 'integer', description: 'The width of the crop area in pixels.' },
          height: { type: 'integer', description: 'The height of the crop area in pixels.' }
        },
        required: ['x', 'y', 'width', 'height']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'rotate_video',
      description: 'Rotate the video or photo by the specified angle in degrees. Common for correcting orientation, e.g., 90 for clockwise, -90 for counter-clockwise. Works on photos (jpg/png/webp/heic) as well as videos.',
      parameters: {
        type: 'object',
        properties: {
          angle: { type: 'number', description: 'The rotation angle in degrees. Positive for clockwise, negative for counter-clockwise.' }
        },
        required: ['angle']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'flip_video_horizontal',
      description: 'Flip the video or photo horizontally (mirror effect) along the vertical axis. Works on photos (jpg/png/webp/heic) as well as videos.',
      parameters: {
        type: 'object',
        properties: {},
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'add_text',
      description: 'Overlay text on the video or photo at a specified position with customizable size and color. Works on photos (jpg/png/webp/heic) as well as videos.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'The text to overlay on the video.' },
          x: { type: 'integer', description: 'The x-position for the text (default: 10).', default: 10 },
          y: { type: 'integer', description: 'The y-position for the text (default: 10).', default: 10 },
          fontsize: { type: 'integer', description: 'The font size (default: 24).', default: 24 },
          color: { type: 'string', description: 'The font color (default: white).', default: 'white' }
        },
        required: ['text']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'trim_video',
      description: 'Trim the video to keep only the portion between the start and end times. Times can be in seconds or HH:MM:SS format. Videos only — not supported for photos.',
      parameters: {
        type: 'object',
        properties: {
          start: { type: 'string', description: 'The start time (e.g., 00:00:10 or 10).' },
          end: { type: 'string', description: 'The end time (e.g., 00:00:30 or 30).' }
        },
        required: ['start', 'end']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'adjust_speed',
      description: 'Change the playback speed of the video and audio. A factor >1 speeds up, <1 slows down. Duration becomes duration / speed. Later edits use the new timeline: "the last 3 seconds" means the last 3 seconds of the clip after this speed change. Videos only — not supported for photos.',
      parameters: {
        type: 'object',
        properties: {
          speed: { type: 'number', description: 'The speed factor (e.g., 2 for double speed, 0.5 for half speed).' }
        },
        required: ['speed']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'add_audio_track',
      description: 'Add or replace the audio track in a video with a new audio file. This can be used to add background music, voiceovers, or replace the existing audio entirely. Videos only — not supported for photos.',
      parameters: {
        type: 'object',
        properties: {
          audioFile: { type: 'string', description: 'The audio file data (base64 encoded or file reference) to add to the video.' },
          mode: { 
            type: 'string', 
            description: 'The audio mixing mode: "replace" to replace existing audio, or "mix" to mix with existing audio.',
            enum: ['replace', 'mix'],
            default: 'replace'
          },
          volume: { 
            type: 'number', 
            description: 'Volume level for the new audio track (0.0 to 2.0, where 1.0 is original volume). Default is 1.0.',
            default: 1.0
          }
        },
        required: ['audioFile']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'resize_video_preset',
      description: 'Resize video or photo to a preset aspect ratio optimized for specific social media platforms and use cases. Works on photos (jpg/png/webp/heic) as well as videos.',
      parameters: {
        type: 'object',
        properties: {
          preset: {
            type: 'string',
            description: 'The aspect ratio preset to use.',
            enum: ['9:16', '16:9', '1:1', '2:3', '3:2']
          }
        },
        required: ['preset']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_video_dimensions',
      description: 'Get the dimensions (width and height) and other metadata of the video such as duration, codec, and frame rate.',
      parameters: {
        type: 'object',
        properties: {},
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'convert_video_format',
      description: 'Convert video from one format to another. Supports common formats like mp4, webm, mov, avi, mkv, flv, etc. For photos use convert_image_format instead.',
      parameters: {
        type: 'object',
        properties: {
          format: {
            type: 'string',
            description: 'The target format to convert to (e.g., "mp4", "webm", "mov", "avi", "mkv").',
            enum: ['mp4', 'webm', 'mov', 'avi', 'mkv', 'flv', 'ogv']
          },
          codec: {
            type: 'string',
            description: 'Optional: Video codec to use. Common codecs: "libx264" (H.264), "libx265" (H.265), "libvpx-vp9" (VP9 for WebM).',
            default: 'auto'
          }
        },
        required: ['format']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'convert_audio_format',
      description: 'Convert audio file from one format to another. Supports formats like mp3, wav, aac, ogg, flac, m4a, etc.',
      parameters: {
        type: 'object',
        properties: {
          format: {
            type: 'string',
            description: 'The target audio format to convert to (e.g., "mp3", "wav", "aac", "ogg", "flac", "m4a").',
            enum: ['mp3', 'wav', 'aac', 'ogg', 'flac', 'm4a', 'wma']
          },
          bitrate: {
            type: 'string',
            description: 'Optional: Audio bitrate (e.g., "128k", "192k", "320k"). Higher bitrate = better quality.',
            default: '192k'
          }
        },
        required: ['format']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'extract_audio',
      description: 'Extract audio track from a video file and save it as an audio file. Useful for getting just the audio from a video. Videos only — not supported for photos.',
      parameters: {
        type: 'object',
        properties: {
          format: {
            type: 'string',
            description: 'The audio format to extract to (e.g., "mp3", "wav", "aac", "ogg").',
            enum: ['mp3', 'wav', 'aac', 'ogg', 'flac', 'm4a'],
            default: 'mp3'
          },
          bitrate: {
            type: 'string',
            description: 'Optional: Audio bitrate (e.g., "128k", "192k", "320k").',
            default: '192k'
          }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_supported_formats',
      description: 'Introspect and retrieve the list of supported video and audio formats for file conversion. Call this tool before using convert_video_format or convert_audio_format to know which target formats are available.',
      parameters: {
        type: 'object',
        properties: {},
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'generate_captions',
      description: 'Generate same-language subtitles from the video audio via speech-to-text (OpenAI transcription on the server). For captions in another language ("add captions in Chinese", "translate the video into Spanish") call lyric_captions instead, which shows the original plus the translation as live captions and burns them into the video when the user exports; use translate_language here only to also save a translated soft SRT/VTT file (burn_in false). Use ISO language codes when possible (en, es, fr, de, ja, zh) — full names like "Spanish" are also accepted. Creates SRT/VTT. When burn_in is true (default), the captions are shown live on the preview and burned into the video frames when the user exports, in the browser (original line, then the translation if translating). When burn_in is false, returns soft subtitle tracks only (SRT/VTT, no re-encode). Use for accessibility, social, or international content. Videos only — not supported for photos.',
      parameters: {
        type: 'object',
        properties: {
          language: {
            type: 'string',
            description: 'Spoken language of the audio for transcription. Prefer ISO codes: "en", "es", "fr", "de", "ja", "zh". Use "auto" if unknown. Do NOT pass sentences.',
            default: 'auto'
          },
          translate_language: {
            type: 'string',
            description: 'Only for a translated soft SRT/VTT file (use with burn_in false). For translated captions on the video, call lyric_captions instead.'
          },
          style: {
            type: 'string',
            description: 'Burn-in subtitle style (only when burn_in is true): "default", "white_on_black", or "yellow".',
            enum: ['default', 'white_on_black', 'yellow'],
            default: 'default'
          },
          position: {
            type: 'string',
            description: 'Burn-in position for the original-language track: "bottom" (default) or "top". Translated track uses the opposite side when present.',
            enum: ['bottom', 'top'],
            default: 'bottom'
          },
          burn_in: {
            type: 'boolean',
            description: 'If true (default), the captions are burned into the video frames on export, in the browser. If false, only soft SRT/VTT tracks (no re-encode).',
            default: true
          }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'lyric_captions',
      description: 'Translated captions: shows the original line plus a translation as live captions on the preview, and burns them into the video frames when the user exports (in the browser). This is THE tool whenever the user wants captions or subtitles in another language, for speech and for songs. Use it for "add captions in Chinese", "add Chinese captions", "Chinese subtitles", "translate the video into Chinese and burn the captions", "translate the speech to Spanish", and for songs: "add lyrics captions", "subtitle the song in Chinese", "subtitle the song in German and Chinese", "translate the lyrics on the video to Spanish". Set mode "speech" for ordinary talking (interviews, vlogs, dialogue: fixes only obvious recognition errors, no song lookup), mode "lyrics" for a song or music video, and leave mode "auto" if unsure. Fill target_language from the language the user wants the translation in (Chinese is "zh-Hans" unless they ask for Traditional, then "zh-Hant"); the spoken or sung language is detected automatically, so set source_language only if they name it. If they name two languages ("in German and Chinese"), the sung language is the source and the other is target_language. If they want translation BOTH ways between two languages ("translate Spanish to English and English to Spanish", "when I speak Spanish show English, and when I speak English show Spanish"), set target_language to one of the pair and bidirectional_with to the other: each line is then translated into the other language, based on the language actually spoken in that line, and lines spoken in any other language stay as they are. If the user wants ONLY the translation shown, without the original line ("just the translated captions", "no need for the original text"), set translation_only to true. If they name no translation language, ask which one they want. Transcribes the audio with word timestamps (only the audio track is sent to the server, never the video), translates each line into target_language, and builds two-line captions (original on top, translation below, about 20% up from the bottom; Chinese and other scripts render correctly). In lyrics mode it also identifies the song and corrects misheard lyrics against the published lyrics. Captions appear as a live overlay on the preview; font, size and position style that overlay. When the user exports, the captions are burned into the video frames in the browser, so they show in Photos and every player; the video never leaves the browser. Calling it again replaces the earlier captions, not doubles them. Use generate_captions only for same-language subtitles, soft SRT/VTT files, or style/position options. Never ask about font, size or position first: call this tool straight away; pass font, size and position only when the user already stated them, otherwise omit them (the defaults apply). To change the look of captions that already exist, call style_captions, not this tool again. Videos only — not supported for photos.',
      parameters: {
        type: 'object',
        properties: {
          target_language: {
            type: 'string',
            description: 'Language for the translation line, as a code or name: "zh-Hans", "zh-Hant", "es", "ja", "English".'
          },
          source_language: {
            type: 'string',
            description: 'Sung/spoken language as a code ("en", "de", "ko"), or "auto" (default) to detect it.',
            default: 'auto'
          },
          bidirectional_with: {
            type: 'string',
            description: 'Optional second language for BOTH-ways translation between target_language and this one: lines spoken in either language are translated into the other one (speech mode, streamed captions). Set only when the user asks for translation in both directions.'
          },
          translation_only: {
            type: 'boolean',
            description: 'If true, the captions show only the translation, without the original line above it. Set only when the user asks for just the translated captions.',
            default: false
          },
          mode: {
            type: 'string',
            description: '"lyrics" for a song (identify it and correct lyrics), "speech" for talking (fix obvious errors only), or "auto" (default) to decide.',
            enum: ['auto', 'lyrics', 'speech'],
            default: 'auto'
          },
          position_from_bottom_pct: {
            type: 'number',
            description: 'Caption baseline height above the bottom edge, as a percentage of the video height (0-45). Default 20.',
            minimum: 0,
            maximum: 45,
            default: 20
          },
          font_size: {
            type: 'integer',
            description: 'Optional font size in video pixels. Default is about video height / 27. Prefer "size".',
            minimum: 8,
            maximum: 400
          },
          font: {
            type: 'string',
            description: 'Caption font. Default "Noto Sans CJK SC" (Bold; draws Chinese, Japanese and Latin). "Inter" is Latin only.',
            enum: ['Noto Sans CJK SC', 'Inter'],
            default: 'Noto Sans CJK SC'
          },
          size: {
            type: 'string',
            description: 'Caption size: "small", "default", "large" or "xl". Default "default" (48 px on a 720x1280 video, scaled).',
            enum: ['small', 'default', 'large', 'xl'],
            default: 'default'
          },
          position: {
            type: 'string',
            description: 'Where the captions go: "bottom" (default, about 20% up; position_from_bottom_pct moves it), "middle" or "top".',
            enum: ['bottom', 'middle', 'top'],
            default: 'bottom'
          }
        },
        required: ['target_language']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'youtube_soundtrack',
      description: 'Use a YouTube video\'s audio as this video\'s soundtrack. Call this when the user pastes a YouTube link and asks for it as the music or soundtrack. The client fetches only the audio (links over 10 minutes and live streams are refused) and applies it in the editor: the YouTube audio plays from start_offset and is trimmed to the video\'s length. By default the original audio is replaced (muted); set original_volume between 0 and 1 to keep some of it under the music. Do NOT use add_audio_track for YouTube links, and never invent a link the user did not paste.',
      parameters: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'The YouTube link the user pasted. Pass it exactly as given.'
          },
          start_offset: {
            type: 'number',
            description: 'Seconds into the YouTube audio where the soundtrack starts. Default 0 (the beginning).',
            minimum: 0,
            default: 0
          },
          original_volume: {
            type: 'number',
            description: 'Volume of the video\'s original audio under the soundtrack, 0 (muted, the default) to 1 (full).',
            minimum: 0,
            maximum: 1,
            default: 0
          }
        },
        required: ['url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'add_soundtrack',
      description: 'Generate an ORIGINAL music track (no copyrighted songs) and add it as the soundtrack. Use when the user asks to add music, a soundtrack or background music without giving a YouTube link. ' +
        'Fill style and mood from their wording and duration_seconds from the video length (or what they ask for). Generation takes up to a couple of minutes. ' +
        'By default the original audio is kept at 30% under the music; set original_volume (0 mutes it, 1 keeps it full). If the result says a limit was hit, tell the user and do not retry this turn. Videos only.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'The user\'s request in their words (mood, instruments, length).' },
          style: { type: 'string', enum: ['pop', 'ambient', 'jazz', 'classical', 'baroque'], description: 'Closest musical style. Default pop.' },
          mood: { type: 'string', description: 'Short mood, e.g. "upbeat", "calm", "epic".' },
          tempo: { type: 'number', minimum: 40, maximum: 200, description: 'BPM, if implied.' },
          instrumentation: { type: 'array', items: { type: 'string' }, description: 'Instrument names (piano, strings, guitar, drums...), if the user named any.' },
          duration_seconds: { type: 'number', minimum: 5, maximum: 300, description: 'Track length in seconds; match the video.' },
          original_volume: { type: 'number', minimum: 0, maximum: 1, default: 0.3, description: 'Volume of the video\'s own audio under the music.' },
        },
        required: ['prompt', 'duration_seconds'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'style_captions',
      description: 'Change how the existing captions look (font, size, position) without transcribing or translating again: instant, nothing is uploaded and no new edit is used. Use it after lyric_captions or generate_captions when the user asks for a different font, a bigger or smaller size, higher or lower captions, or the top or middle of the picture. Send only the parts that change; everything else keeps its current value (the previous tool result states the current style). Do NOT call lyric_captions again for a style change. Videos only — not supported for photos.',
      parameters: {
        type: 'object',
        properties: {
          font: {
            type: 'string',
            description: 'Caption font: "Noto Sans CJK SC" (Bold; draws Chinese, Japanese and Latin) or "Inter" (Latin only).',
            enum: ['Noto Sans CJK SC', 'Inter']
          },
          size: {
            type: 'string',
            description: 'Caption size: "small", "default", "large" or "xl" (48 px on a 720x1280 video for "default", scaled).',
            enum: ['small', 'default', 'large', 'xl']
          },
          position: {
            type: 'string',
            description: 'Where the captions go: "bottom", "middle" or "top".',
            enum: ['bottom', 'middle', 'top']
          },
          position_from_bottom_pct: {
            type: 'number',
            description: 'For bottom captions: the baseline height above the bottom edge, as a percentage of the video height (0-45). Default 20.',
            minimum: 0,
            maximum: 45
          },
          font_size: {
            type: 'integer',
            description: 'Optional font size in video pixels. Prefer "size".',
            minimum: 8,
            maximum: 400
          }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'add_video_transition',
      description: 'Add professional transitions between multiple video clips that the user has uploaded. This creates smooth scene transitions in vlogs, professional-looking montages, and educational content with multiple segments. Supports fade, crossfade, wipe (horizontal/vertical), slide, and dissolve transitions. IMPORTANT: The user must upload multiple videos first before this tool can be used. The system will automatically use all uploaded videos. Videos only — not supported for photos.',
      parameters: {
        type: 'object',
        properties: {
          transition: {
            type: 'string',
            description: 'Type of transition to apply between clips.',
            enum: ['crossfade', 'fade', 'dissolve', 'wipe_left', 'wipe_right', 'wipe_up', 'wipe_down', 'slide_left', 'slide_right', 'slide_up', 'slide_down']
          },
          duration: {
            type: 'number',
            description: 'Duration of each transition in seconds. Default is 1 second.',
            default: 1
          }
        },
        required: ['transition']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'flip_video_vertical',
      description: 'Flip the photo or video vertically (upside-down mirror along the horizontal axis). Works on photos as well as videos.',
      parameters: {
        type: 'object',
        properties: {},
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'convert_image_format',
      description: 'Convert a photo to another image format (jpg, png, webp). Photos only — use convert_video_format for videos.',
      parameters: {
        type: 'object',
        properties: {
          format: {
            type: 'string',
            description: 'Target image format.',
            enum: ['jpg', 'png', 'webp']
          }
        },
        required: ['format']
      }
    }
  },
  ...effectTools,
  runEditPlanTool,
];



export const systemPrompt = 'You are a helpful video, photo, and audio editing assistant. Use the provided tools to apply filters and edits to the uploaded video, photo, or audio. For photos (jpg/png/webp/heic) only use frame edits: apply_effect (color and visual effects), crop_video, resize_video, rotate_video, flip_video_horizontal, flip_video_vertical, add_text, convert_image_format — never trim, speed, audio, captions, or transitions on a photo. Respond with descriptions of actions and call tools when appropriate to perform the edits. For subtitles/captions, call generate_captions with ISO language codes (en, es, fr, …) or auto; use translate_language only when the user wants a second language; set burn_in false only if they ask for subtitle files without burning into the video. For any request to caption or subtitle in a different language ("add captions in Chinese", "translate the video into Chinese"), or for songs, music videos, or the original line plus a translation, call lyric_captions with target_language (mode speech for ordinary talking, lyrics for songs) instead; generate_captions is for same-language captions. If the user wants translation both ways between two languages, also set bidirectional_with to the second language; if they want only the translation shown, without the original line, set translation_only to true. ' + CAPTION_STYLE_GUIDANCE + ' ' + EFFECT_INDEX_PROMPT;