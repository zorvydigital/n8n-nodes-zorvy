// Runs the built node against a pretend Zorvy on localhost: `npm run build` first.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { after, before, beforeEach, test } from 'node:test';

const require = createRequire(import.meta.url);
const { Zorvy } = require('../dist/nodes/Zorvy/Zorvy.node.js');
const { ZorvyApi } = require('../dist/credentials/ZorvyApi.credentials.js');

const KEY = 'sk_test_key';
const PDF = Buffer.from('%PDF-1.7 pretend');
const server = createServer();
let origin;
/** What the pretend API was asked, and how it answers: `handle(request)` gives [status, body, headers]. */
let asked;
let handle;

before(async () => {
	server.on('request', async (request, response) => {
		let body = '';
		for await (const part of request) body += part;
		const seen = {
			method: request.method,
			path: request.url,
			headers: request.headers,
			body: body ? JSON.parse(body) : undefined,
		};
		asked.push(seen);
		const [status, answer, headers = {}] = handle(seen);
		response.writeHead(status, headers);
		response.end(Buffer.isBuffer(answer) ? answer : JSON.stringify(answer));
	});
	await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
	origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const finished = (more = {}) => ({
	id: 'r1',
	status: 'succeeded',
	template_id: 'tpl_a',
	template_version: 3,
	created_at: '2026-12-20T10:00:00Z',
	expires_at: '2026-12-27T10:00:00Z',
	page_count: 1,
	size_bytes: PDF.length,
	download_url: `${origin}/store/r1?signature=x`,
	...more,
});

/** An API that finishes a render after it has been asked `polls` times. */
const working = (polls = 1) => {
	let left = polls;
	return ({ method, path }) => {
		if (path.startsWith('/store/')) return [200, PDF];
		if (method === 'POST') return [202, { id: 'r1', status_url: 'ignored' }];
		return [200, --left > 0 ? finished({ status: 'running', download_url: null }) : finished()];
	};
};
beforeEach(() => {
	asked = [];
	handle = working();
});

async function http(options) {
	const response = await fetch(options.url, {
		method: options.method ?? 'GET',
		headers: { 'content-type': 'application/json', ...options.headers },
		body: options.body && JSON.stringify(options.body),
	});
	if (!options.ignoreHttpStatusErrors && !response.ok) throw new Error(`status ${response.status}`);
	const bytes = Buffer.from(await response.arrayBuffer());
	if (options.encoding === 'arraybuffer') return bytes;
	let body = bytes.toString();
	try {
		body = JSON.parse(body);
	} catch {}
	return { statusCode: response.status, headers: Object.fromEntries(response.headers), body };
}

const context = (parameters = {}, { items = [{}], carryOn = false, signal, url } = {}) => ({
	getInputData: () => items.map((json) => ({ json })),
	getNode: () => ({ name: 'Zorvy', type: 'zorvy', typeVersion: 1, parameters: {} }),
	continueOnFail: () => carryOn,
	getExecutionCancelSignal: () => signal,
	getCredentials: async () => ({ apiKey: KEY, baseUrl: url ?? `${origin}/` }),
	getNodeParameter: (name, i, fallback) => {
		const all = {
			operation: 'create',
			template: 'tpl_a',
			data: items[i],
			output: 'file',
			binaryPropertyName: 'data',
			options: {},
			...parameters,
		};
		return all[name] ?? fallback;
	},
	helpers: {
		httpRequest: http,
		httpRequestWithAuthentication: (_, options) =>
			http({ ...options, headers: { ...options.headers, authorization: `Bearer ${KEY}` } }),
		prepareBinaryData: async (bytes, fileName, mimeType) => ({ bytes, fileName, mimeType }),
	},
});
const run = async (...options) => (await new Zorvy().execute.call(context(...options)))[0];
const fails = async (...options) => {
	try {
		await run(...options);
	} catch (error) {
		return error;
	}
	assert.fail('it did not fail');
};

test('sends the item, waits and returns the file', async () => {
	handle = working(3);
	const [item] = await run({}, { items: [{ title: 'Hello' }] });
	const [submit, ...rest] = asked;
	assert.equal(submit.path, '/v1/renders');
	assert.deepEqual(submit.body, { template_id: 'tpl_a', data: { title: 'Hello' } });
	assert.equal(submit.headers.authorization, `Bearer ${KEY}`);
	assert.match(submit.headers['idempotency-key'], /^[0-9a-f-]{36}$/);
	assert.equal(rest.filter(({ path }) => path === '/v1/renders/r1').length, 3);
	assert.deepEqual(item.binary.data, {
		bytes: PDF,
		fileName: 'r1.pdf',
		mimeType: 'application/pdf',
	});
	assert.equal(item.json.page_count, 1);
	assert.equal(item.json.download_url, undefined);
	assert.deepEqual(item.pairedItem, { item: 0 });
});

test('never sends the key to the file store', async () => {
	await run();
	const store = asked.filter(({ path }) => path.startsWith('/store/'));
	assert.equal(store.length, 1);
	assert.equal(store[0].headers.authorization, undefined);
});

test('returns a link without downloading', async () => {
	const [item] = await run({ output: 'link' });
	assert.match(item.json.download_url, /signature/);
	assert.equal(item.binary, undefined);
	assert.equal(asked.filter(({ path }) => path.startsWith('/store/')).length, 0);
});

test('makes one PDF for each item, in order', async () => {
	const items = [{ n: 1 }, { n: 2 }, { n: 3 }];
	const results = await run({}, { items });
	assert.deepEqual(
		results.map(({ pairedItem }) => pairedItem.item),
		[0, 1, 2],
	);
	const sent = asked.filter(({ method }) => method === 'POST');
	assert.deepEqual(
		sent.map(({ body }) => body.data),
		items,
	);
	assert.equal(new Set(sent.map(({ headers }) => headers['idempotency-key'])).size, 3);
});

test('stops waiting in time and says how to go on', async () => {
	handle = working(Infinity);
	const start = Date.now();
	const error = await fails({ options: { waitTime: 1 } });
	assert.ok(Date.now() - start < 2000);
	assert.match(error.message, /not ready after 1 seconds/);
	assert.match(error.description, /'Get PDF' with the ID r1/);
	// Asks less and less often.
	assert.ok(asked.length < 7, `${asked.length} requests`);
});

test('does not wait at all if told so', async () => {
	const [item] = await run({ options: { waitTime: 0 } });
	assert.deepEqual(item.json, { id: 'r1', status: 'queued' });
	assert.equal(asked.length, 1);
	handle = working(Infinity);
	const [later] = await run({ operation: 'get', renderId: ' r1 ', options: { waitTime: 0 } });
	assert.deepEqual(later.json, { id: 'r1', status: 'running' });
});

test('gets a PDF made earlier, by its ID only', async () => {
	const [item] = await run({ operation: 'get', renderId: '../templates?x=1' });
	assert.equal(asked[0].path, '/v1/renders/..%2Ftemplates%3Fx%3D1');
	assert.equal(item.binary.data.fileName, 'r1.pdf');
	assert.match((await fails({ operation: 'get', renderId: ' ' })).message, /'PDF ID' is empty/);
});

test('stops when the workflow is stopped', async () => {
	handle = working(Infinity);
	const start = Date.now();
	await fails({}, { signal: AbortSignal.timeout(300) });
	assert.ok(Date.now() - start < 3000);
});

test('names files without paths', async () => {
	for (const [fileName, expected] of [
		['Invoice 7', 'Invoice 7.pdf'],
		['a.PDF', 'a.PDF'],
		['../../etc/x', '..-..-etc-x.pdf'],
		['  ', 'r1.pdf'],
	]) {
		const [item] = await run({ options: { fileName } });
		assert.equal(item.binary.data.fileName, expected);
	}
});

test('a wrong field is named, and nothing is tried again', async () => {
	const fields = [{ field: '/data/total', message: 'is required' }];
	handle = () => [422, { error: { code: 'invalid_input', message: 'It does not fit.', fields } }];
	const error = await fails();
	assert.equal(error.message, 'It does not fit.');
	assert.match(error.description, /\/data\/total: is required/);
	assert.equal(asked.length, 1);
});

test('waits when busy, with the same idempotency key, but not for next month', async () => {
	const usual = working();
	let refusals = 1;
	handle = (seen) =>
		seen.method === 'POST' && refusals-- > 0
			? [429, { error: { code: 'queue_full', message: 'Full' } }, { 'retry-after': '1' }]
			: usual(seen);
	await run();
	const keys = asked.filter(({ method }) => method === 'POST').map((r) => r.headers);
	assert.equal(keys.length, 2);
	assert.equal(keys[0]['idempotency-key'], keys[1]['idempotency-key']);

	asked = [];
	const error = { code: 'quota_exceeded', message: 'No renders left.' };
	handle = () => [429, { error }, { 'retry-after': '900000' }];
	assert.equal((await fails()).message, 'No renders left.');
	assert.equal(asked.length, 1);
	// Nor for longer than the node may wait.
	handle = () => [429, { error: { code: 'queue_full', message: 'Full' } }, { 'retry-after': '99' }];
	assert.equal((await fails()).message, 'Full');
});

test('tries a fault again, a few times', async () => {
	const usual = working();
	let faults = 2;
	handle = (seen) =>
		faults-- > 0 ? [503, { error: { code: 'x', message: 'Down' } }] : usual(seen);
	await run();
	faults = Infinity;
	asked = [];
	assert.equal((await fails()).message, 'Down');
	assert.equal(asked.length, 3);
});

test('a wrong address or key says what to check', async () => {
	assert.match((await fails({}, { url: 'http://127.0.0.1:1' })).description, /'API URL'/);
	handle = () => [404, Buffer.from('<html>')];
	assert.match((await fails()).description, /'API URL'/);
	handle = () => [401, { error: { code: 'unauthorized', message: 'No.' } }];
	const error = await fails();
	assert.match(error.description, /'API Key'/);
	assert.ok(!JSON.stringify(error).includes(KEY));
});

test('a failed or deleted PDF is explained', async () => {
	const failed = {
		status: 'failed',
		error_code: 'missing_glyphs',
		error_message: 'No such letter.',
	};
	const usual = working();
	handle = (seen) => (seen.method === 'POST' ? usual(seen) : [200, finished(failed)]);
	const error = await fails();
	assert.equal(error.message, 'No such letter.');
	assert.match(error.description, /missing_glyphs.*r1/);
	handle = (seen) =>
		seen.method === 'POST' ? usual(seen) : [200, finished({ download_url: null })];
	assert.match((await fails()).message, /has been deleted/);
});

test('a download is tried again, then explained without the link', async () => {
	const usual = working();
	let faults = 2;
	handle = (seen) =>
		seen.path.startsWith('/store/') && faults-- > 0 ? [503, { no: 1 }] : usual(seen);
	assert.ok((await run())[0].binary);
	faults = Infinity;
	const error = await fails();
	assert.match(error.message, /ready but could not be downloaded/);
	assert.match(error.description, /'Get PDF' with the ID r1/);
	assert.ok(!error.description.includes('signature'));
});

test('data has to be one object', async () => {
	assert.match((await fails({ data: '{' })).message, /not valid JSON/);
	for (const data of ['[1]', [1], '"x"', 'null']) {
		assert.match((await fails({ data })).message, /one JSON object/);
	}
	assert.equal(asked.length, 0);
	await run({ data: '{"a":1}' });
	assert.deepEqual(asked[0].body.data, { a: 1 });
});

test('carries on after a failed item if told so', async () => {
	const usual = working(0);
	handle = (seen) =>
		seen.body?.data.bad
			? [422, { error: { code: 'invalid_input', message: 'Bad.' } }]
			: usual(seen);
	const items = [{ bad: true }, { good: true }];
	const results = await run({}, { items, carryOn: true });
	assert.equal(results[0].json.error, 'Bad.');
	assert.deepEqual(results[0].pairedItem, { item: 0 });
	assert.ok(results[1].binary);
});

test('lists templates, your own first', async () => {
	handle = () => [
		200,
		{
			templates: [
				{ id: 'tpl_sys_b', kind: 'system', name: 'Report' },
				{ id: 'tpl_sys_a', kind: 'system', name: 'Invoice' },
				{ id: 'tpl_usr_c', kind: 'custom', name: 'Our invoice' },
			],
		},
	];
	const search = new Zorvy().methods.listSearch.searchTemplates;
	const names = async (filter) =>
		(await search.call(context(), filter)).results.map(({ name }) => name);
	assert.deepEqual(await names(), ['Our invoice', 'Invoice (built in)', 'Report (built in)']);
	assert.deepEqual(await names('INVOICE'), ['Our invoice', 'Invoice (built in)']);
});

test('the key is a password field and its test needs the right permission', () => {
	const credential = new ZorvyApi();
	assert.equal(credential.properties[0].typeOptions.password, true);
	assert.equal(credential.test.request.url, '/v1/usage');
});
