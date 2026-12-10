// Only the offline CLI test puts this substitute for ego-browser on the child process PATH.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { EgoDraftPage } from '../../src/ego-draft-page.js';

const dir = process.env.DRAFT_TEST_DIR;
const record = join(dir, 'platform.json');
const events = join(dir, 'platform-events');
const log = event => appendFileSync(events, event + '\n');
Object.assign(EgoDraftPage.prototype, {
  async assertIdentity() {
    this.editorAction = 'verify_identity';
    log('identity');
    if (process.env.DRAFT_TEST_IDENTITY === 'fail') throw Error('unclassified SDK exception');
    if (this.userId !== '100') throw Error('Unexpected test identity');
  },
  async findRecord(input, entry) {
    this.editorAction = 'open_draft_list';
    this.listVerified = true;
    log('lookup');
    if (!existsSync(record)) return null;
    const stored = JSON.parse(readFileSync(record));
    if (stored.title !== input.title) return null;
    return { id: '137', status: 'draft_saved', url: 'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=137',
      contentMatches: process.env.DRAFT_TEST_UNCERTAIN !== 'yes' && stored.signature === input.signature
        && entry?.manifest?.signature === stored.signature };
  },
  async prepare(input, checkpoint) {
    log('edit');
    this.fixtureArticle = { title: input.title, signature: input.signature };
    checkpoint('137', { stage: 'image_1' });
    if (process.env.DRAFT_TEST_CAPTION === 'fail') {
      this.editorAction = 'fill_caption_1';
      throw Error('unclassified SDK exception');
    }
    return { signature: input.signature };
  },
  async checkReady() {},
  async submit() {
    log('save');
    writeFileSync(record, JSON.stringify(this.fixtureArticle));
    if (process.env.DRAFT_TEST_WAIT === 'yes') {
      const deadline = Date.now() + 10000;
      while (!existsSync(join(dir, 'release'))) {
        if (Date.now() > deadline) throw Error('Timed out waiting for test caller');
        await delay(20);
      }
    }
  },
});
globalThis.profiles = () => [];
globalThis.taskSpace = async (_name, { profileId }) => {
  if (profileId !== 'fake-profile') throw Error('Unexpected test profile');
  return { page: () => ({}), finish: async () => {} };
};
// Run the ordinary worker invocation with the controlled SDK and driver above.
const invocation = readFileSync(0);
await import('data:text/javascript;base64,' + invocation.toString('base64'));
