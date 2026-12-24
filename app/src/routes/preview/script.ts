import type {
  Activity,
  ListingLine,
  Picture,
  Subtask,
  TraceStep,
} from '#lib/types/agent.js'

import coverNight from './cover-night.svg'
import cover from './cover.svg'
import sketch from './sketch.svg'

interface ListingData {
  title?: string
  fact?: string
  added?: number
  deleted?: number
  lines: ListingLine[]
}

interface FailureData {
  title: string
  note?: string
  detail?: string
}

export type Block =
  | { type: 'text'; words: string[] }
  | { type: 'listing'; listing: ListingData }
  | { type: 'failure'; failure: FailureData }
  | { type: 'subtasks'; tasks: Subtask[] }
  | { type: 'pictures'; pictures: Picture[] }

export interface Turn {
  id: number
  time: string
  prompt: string
  attachments?: readonly Picture[]
  /**
   * How long the turn has run.
   */
  ms?: number
  failed?: boolean
  steps: TraceStep[]
  summary: string
  blocks: Block[]
  open: boolean
  done: boolean
}

/**
 * One thing the agent does, in the order it happens.
 */
export type Beat =
  | {
      type: 'step'
      now: string
      activity: Activity
      step: Omit<TraceStep, 'state'>
      fails?: boolean
    }
  | {
      type: 'retry'
      reason: string
      seconds: number
      attempt: number
      attempts: number
    }
  | { type: 'failure'; failure: FailureData }
  | { type: 'subtasks'; plans: readonly SubtaskPlan[]; atOnce: number }
  | { type: 'picture'; now: string; ms: number; picture: Picture }
  | { type: 'text'; text: string }
  | { type: 'listing'; listing: ListingData }

/**
 * A subagent's part: how long it takes and how it ends.
 */
export interface SubtaskPlan {
  id: string
  title: string
  doing: string
  ms: number
  ends: 'done' | 'error'
  result: string
}

export interface Choice {
  label: string
  next: Script
}

export interface Script {
  beats: readonly Beat[]
  summary: string
  failed?: boolean
  choices?: readonly Choice[]
}

export interface Scenario {
  id: string
  label: string
  topic: string
  project: string
  before: readonly Turn[]
  draft: string
  attachments?: readonly Picture[]
  script: Script
}

const earlier: Turn = {
  id: 0,
  time: '09:12',
  prompt: 'Why did last night’s backup skip a file?',
  summary: 'Searched the logs and read two files',
  open: false,
  done: true,
  steps: [
    { id: 'a', state: 'done', verb: 'Thought', ms: 900 },
    {
      id: 'b',
      state: 'done',
      verb: 'Searched logs for',
      subject: 'backup',
      ms: 600,
    },
    {
      id: 'c',
      state: 'done',
      verb: 'Read',
      subject: 'logs/gateway.log',
      ms: 450,
    },
    {
      id: 'd',
      state: 'done',
      verb: 'Read',
      subject: 'jobs/backup.py',
      ms: 700,
    },
    { id: 'e', state: 'done', verb: 'Thought', ms: 1500 },
  ],
  blocks: [
    {
      type: 'text',
      words:
        'It was `sessions.db`. Something was still writing to it at 02:00, and the job treats a locked file the same as a missing one.'.split(
          ' ',
        ),
    },
    {
      type: 'listing',
      listing: {
        title: 'jobs/backup.py',
        lines: [
          { number: 41, text: 'def copy_file(source, target):' },
          { number: 42, text: '    try:' },
          { number: 43, text: '        shutil.copy2(source, target)' },
          { number: 44, text: '    except OSError:', kind: 'mark' },
          { number: 45, text: '        return None', kind: 'mark' },
        ],
      },
    },
    {
      type: 'text',
      words:
        'So it was skipped without an error. The other 214 files are fine.'.split(
          ' ',
        ),
    },
  ],
}

const cleanup: Script = {
  summary: 'Ran one command',
  beats: [
    {
      type: 'step',
      now: 'Backing up',
      activity: 'working',
      step: {
        id: 'a',

        verb: 'Ran',
        subject: 'python jobs/backup.py',
        ms: 2600,
      },
    },
    {
      type: 'text',
      text: 'Done. All 215 files are copied, including `sessions.db`.',
    },
  ],
}

const tonight: Script = {
  summary: 'Checked the schedule',
  beats: [
    {
      type: 'step',
      now: 'Checking the schedule',
      activity: 'working',
      step: { id: 'a', verb: 'Read', subject: 'the schedule', ms: 500 },
    },
    {
      type: 'text',
      text: 'It runs at 02:00. I will tell you here if a file stays locked.',
    },
  ],
}

const fix: Script = {
  summary: 'Edited one file and ran the tests',
  choices: [
    { label: 'Back up now', next: cleanup },
    { label: 'Wait for tonight', next: tonight },
  ],
  beats: [
    {
      type: 'step',
      now: 'Thinking',
      activity: 'thinking',
      step: { id: 'a', verb: 'Thought', ms: 1100 },
    },
    {
      type: 'step',
      now: 'Reading tests/test_backup.py',
      activity: 'working',
      step: {
        id: 'b',

        verb: 'Read',
        subject: 'tests/test_backup.py',
        ms: 600,
      },
    },
    {
      type: 'step',
      now: 'Editing jobs/backup.py',
      activity: 'working',
      step: {
        id: 'c',

        verb: 'Edited',
        subject: 'jobs/backup.py',
        ms: 1400,
      },
    },
    {
      type: 'listing',
      listing: {
        title: 'jobs/backup.py',
        added: 8,
        deleted: 4,
        lines: [
          { number: 41, text: 'def copy_file(source, target):' },
          { number: 42, text: '    try:', kind: 'remove' },
          {
            number: 43,
            text: '        shutil.copy2(source, target)',
            kind: 'remove',
          },
          { number: 44, text: '    except OSError:', kind: 'remove' },
          { number: 45, text: '        return None', kind: 'remove' },
          { number: 42, text: '    failure = None', kind: 'add' },
          { number: 43, text: '    for wait in (0, 2, 2):', kind: 'add' },
          { number: 44, text: '        time.sleep(wait)', kind: 'add' },
          { number: 45, text: '        try:', kind: 'add' },
          {
            number: 46,
            text: '            return shutil.copy2(source, target)',
            kind: 'add',
          },
          {
            number: 47,
            text: '        except OSError as error:',
            kind: 'add',
          },
          { number: 48, text: '            failure = error', kind: 'add' },
          {
            number: 49,
            text: '    raise BackupError(source) from failure',
            kind: 'add',
          },
        ],
      },
    },
    {
      type: 'step',
      now: 'Running the tests',
      activity: 'working',
      step: {
        id: 'd',

        verb: 'Ran',
        subject: 'pytest tests/test_backup.py -q',
        ms: 2200,
      },
    },
    {
      type: 'listing',
      listing: {
        lines: [
          { text: 'pytest tests/test_backup.py -q', kind: 'command' },
          { text: '.........                                    [100%]' },
          { text: '9 passed in 1.42s' },
        ],
      },
    },
    {
      type: 'text',
      text: 'A locked file now gets three tries, two seconds apart. If it stays locked, the job reports it instead of skipping it. Last night’s copy still has no `sessions.db`.',
    },
  ],
}

const retry: Script = {
  summary: 'Read the last seven reports',
  beats: [
    {
      type: 'step',
      now: 'Thinking',
      activity: 'thinking',
      step: { id: 'a', verb: 'Thought', ms: 700 },
    },
    {
      type: 'retry',
      reason: 'The model is busy',
      seconds: 2,
      attempt: 1,
      attempts: 4,
    },
    {
      type: 'retry',
      reason: 'The model is still busy',
      seconds: 4,
      attempt: 2,
      attempts: 4,
    },
    {
      type: 'step',
      now: 'Reading reports/',
      activity: 'working',
      step: { id: 'b', verb: 'Read', subject: 'reports/', ms: 900 },
    },
    {
      type: 'text',
      text: 'Six nights were clean. Wednesday skipped one file, `sessions.db`, and that is already fixed.',
    },
  ],
}

const resumed: Script = {
  summary: 'Picked up where it stopped',
  beats: [
    {
      type: 'step',
      now: 'Running restic check',
      activity: 'working',
      step: { id: 'a', verb: 'Ran', subject: 'restic check', ms: 1600 },
    },
    {
      type: 'text',
      text: 'The archive is intact. All 215 files can be restored.',
    },
  ],
}

const failure: Script = {
  summary: 'Stopped before finishing',
  failed: true,
  choices: [
    { label: 'Try again', next: resumed },
    { label: 'Use another model', next: resumed },
  ],
  beats: [
    {
      type: 'step',
      now: 'Mounting /mnt/backup',
      activity: 'working',
      step: {
        id: 'a',
        verb: 'Could not open',
        subject: '/mnt/backup',
        ms: 600,
      },
      fails: true,
    },
    {
      type: 'step',
      now: 'Listing /srv/backup',
      activity: 'working',
      step: { id: 'b', verb: 'Listed', subject: '/srv/backup', ms: 800 },
    },
    {
      type: 'text',
      text: 'The archive has moved to `/srv/backup`. I found last night’s copy there and',
    },
    {
      type: 'retry',
      reason: 'Lost the connection to the model',
      seconds: 3,
      attempt: 4,
      attempts: 4,
    },
    {
      type: 'failure',
      failure: {
        title: 'The model could not be reached',
        note: 'Nothing was changed. The answer so far is kept.',
        detail: 'connection · 4 attempts',
      },
    },
  ],
}

const subagents: Script = {
  summary: 'Asked three subagents',
  beats: [
    {
      type: 'step',
      now: 'Planning',
      activity: 'thinking',
      step: { id: 'a', verb: 'Thought', ms: 800 },
    },
    {
      type: 'step',
      now: 'Starting subagents',
      activity: 'working',
      step: { id: 'b', verb: 'Started', subject: '3 subagents', ms: 300 },
    },
    {
      type: 'subtasks',
      atOnce: 2,
      plans: [
        {
          id: 'media',
          title: 'Media server',
          doing: 'Reading its certificate',
          ms: 3400,
          ends: 'done',
          result: 'Valid until 2 March.',
        },
        {
          id: 'git',
          title: 'Git server',
          doing: 'Reading its certificate',
          ms: 5200,
          ends: 'done',
          result: 'Expires in 6 days. Automatic renewal is off.',
        },
        {
          id: 'nas',
          title: 'Storage',
          doing: 'Connecting to nas.local',
          ms: 3000,
          ends: 'error',
          result: 'No answer from nas.local on port 443.',
        },
      ],
    },
    {
      type: 'text',
      text: 'The Git server needs attention: its certificate runs out in 6 days. I could not check the storage box, because it did not answer.',
    },
  ],
}

const COVER = {
  name: 'cover.svg',
  alt: 'Three folded-paper mountains under a pale sun',
  width: 1200,
  height: 750,
}

const night: Script = {
  summary: 'Made one image',
  beats: [
    {
      type: 'picture',
      now: 'Making the image',
      ms: 2600,
      picture: {
        ...COVER,
        name: 'cover-night.svg',
        alt: 'The same mountains at night',
        src: coverNight,
      },
    },
    { type: 'text', text: 'Same mountains, after dark.' },
  ],
}

const images: Script = {
  summary: 'Made one image from your sketch',
  choices: [{ label: 'Make it night', next: night }],
  beats: [
    {
      type: 'step',
      now: 'Looking at sketch.svg',
      activity: 'thinking',
      step: {
        id: 'a',
        verb: 'Looked at',
        subject: 'sketch.svg',
        ms: 900,
      },
    },
    {
      type: 'picture',
      now: 'Making the image',
      ms: 3200,
      picture: { ...COVER, src: cover },
    },
    {
      type: 'text',
      text: 'I kept your three peaks and the sun, and left room at the bottom for a title.',
    },
  ],
}

export const scenarios: readonly [Scenario, ...Scenario[]] = [
  {
    id: 'answer',
    label: 'Answer',
    topic: 'Nightly backup',
    project: '~/work/homelab',
    before: [earlier],
    draft: 'Wait for the lock instead, then run the tests',
    script: fix,
  },
  {
    id: 'retry',
    label: 'Retry',
    topic: 'Weekly report',
    project: '~/work/homelab',
    before: [],
    draft: 'How did the backups go this week?',
    script: retry,
  },
  {
    id: 'failure',
    label: 'Failure',
    topic: 'Restore test',
    project: '~/work/homelab',
    before: [],
    draft: 'Check that last night’s archive can be restored',
    script: failure,
  },
  {
    id: 'subagents',
    label: 'Subagents',
    topic: 'Certificates',
    project: '~/work/homelab',
    before: [],
    draft: 'Are any of our certificates about to expire?',
    script: subagents,
  },
  {
    id: 'images',
    label: 'Images',
    topic: 'Docs cover',
    project: '~/work/docs',
    before: [],
    draft: 'Turn this sketch into a cover for the docs',
    attachments: [
      {
        name: 'sketch.svg',
        alt: 'A pencil sketch of three mountains and a sun',
        width: 800,
        height: 800,
        src: sketch,
      },
    ],
    script: images,
  },
]
