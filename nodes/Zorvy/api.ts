import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, sleep } from 'n8n-workflow';

type Context = IExecuteFunctions | ILoadOptionsFunctions;

export interface Render extends IDataObject {
	id: string;
	status: 'queued' | 'running' | 'succeeded' | 'failed';
	download_url?: string | null;
	error_code?: string | null;
	error_message?: string | null;
}

interface Answer {
	statusCode: number;
	headers: Record<string, string | undefined>;
	body: unknown;
}

interface Problem {
	code?: string;
	message?: string;
	fields?: Array<{ field: string; message: string }>;
}

/** How often an unreachable or faulty API is asked again. */
const FAULTS = 3;
const REQUEST_TIMEOUT_MS = 30_000;

export const isAborted = (context: Context) =>
	'getExecutionCancelSignal' in context && context.getExecutionCancelSignal()?.aborted === true;

const hint = (status: number, problem: Problem): string | undefined => {
	if (problem.fields?.length) {
		const shown = problem.fields.slice(0, 10).map((f) => `${f.field}: ${f.message}`);
		const more = problem.fields.length - shown.length;
		return shown.join('\n') + (more > 0 ? `\nand ${more} more` : '');
	}
	if (status === 401) return "Check the 'API Key' in the Zorvy credential.";
	if (status === 403) return 'Create a key with permission to render in the Zorvy dashboard.';
	if (problem.code === 'quota_exceeded') return 'Change the plan in Zorvy, or wait for next month.';
	return undefined;
};

/**
 * Calls the API. Waits and asks again while it is busy, until `until`, and a few times if it
 * cannot be reached. A request that creates something therefore needs an `Idempotency-Key`.
 */
export async function call(
	context: Context,
	options: Pick<IHttpRequestOptions, 'method' | 'body' | 'headers'> & { path: string },
	until: number,
	itemIndex = 0,
): Promise<IDataObject> {
	const credentials = await context.getCredentials('zorvyApi');
	const { path, ...rest } = options;
	const request: IHttpRequestOptions = {
		...rest,
		url: String(credentials.baseUrl).trim().replace(/\/+$/, '') + path,
		json: true,
		timeout: REQUEST_TIMEOUT_MS,
		returnFullResponse: true,
		ignoreHttpStatusErrors: true,
	};
	for (let faults = 0; ; ) {
		let answer: Answer;
		try {
			answer = (await context.helpers.httpRequestWithAuthentication.call(
				context,
				'zorvyApi',
				request,
			)) as Answer;
		} catch (error) {
			if (++faults < FAULTS && !isAborted(context)) {
				await sleep(faults * 500);
				continue;
			}
			throw new NodeApiError(context.getNode(), error as JsonObject, {
				itemIndex,
				message: 'Zorvy could not be reached',
				description: `Check the 'API URL' in the Zorvy credential. ${(error as Error).message}`,
			});
		}
		const { statusCode: status, body } = answer;
		const object = body !== null && typeof body === 'object' ? (body as IDataObject) : undefined;
		if (status >= 200 && status < 300 && object) return object;

		const problem = (object?.error ?? {}) as Problem;
		if (status === 429 && problem.code !== 'quota_exceeded') {
			const wait = Math.max(1, Number(answer.headers['retry-after']) || 1) * 1000;
			if (Date.now() + wait < until && !isAborted(context)) {
				await sleep(wait);
				continue;
			}
		} else if (status >= 500 && ++faults < FAULTS && !isAborted(context)) {
			await sleep(faults * 500);
			continue;
		}
		throw new NodeApiError(context.getNode(), { ...problem } as JsonObject, {
			itemIndex,
			httpCode: String(status),
			message: problem.message ?? `This address did not answer like Zorvy (status ${status})`,
			description:
				hint(status, problem) ?? (object ? '' : "Check the 'API URL' in the credential."),
		});
	}
}

/** Asks for a render until it is finished or `until` has passed. */
export async function waitForRender(
	context: IExecuteFunctions,
	id: string,
	until: number,
	itemIndex: number,
): Promise<Render> {
	// A page takes milliseconds, so ask early, then less and less often.
	for (let pause = 250; ; pause = Math.min(pause * 1.5, 3000)) {
		const path = `/v1/renders/${encodeURIComponent(id)}`;
		const render = (await call(context, { path }, until, itemIndex)) as Render;
		const left = until - Date.now();
		if (['succeeded', 'failed'].includes(render.status) || left <= 0 || isAborted(context)) {
			return render;
		}
		await sleep(Math.min(pause, left));
	}
}

/** Fetches the PDF. The link works by itself: the API key must not go to the file store. */
export async function download(
	context: IExecuteFunctions,
	render: Render,
	itemIndex: number,
): Promise<Buffer> {
	for (let faults = 0; ; ) {
		try {
			const file = await context.helpers.httpRequest({
				url: String(render.download_url),
				encoding: 'arraybuffer',
				timeout: REQUEST_TIMEOUT_MS,
			});
			return Buffer.from(file as ArrayBuffer);
		} catch (error) {
			if (++faults < FAULTS && !isAborted(context)) {
				await sleep(faults * 500);
				continue;
			}
			throw new NodeApiError(context.getNode(), error as JsonObject, {
				itemIndex,
				message: 'The PDF is ready but could not be downloaded',
				description: `Try 'Get PDF' with the ID ${render.id}. ${(error as Error).message}`,
			});
		}
	}
}
