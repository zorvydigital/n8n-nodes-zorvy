import { randomUUID } from 'crypto';
import type {
	IDataObject,
	IExecuteFunctions,
	ILoadOptionsFunctions,
	INodeExecutionData,
	INodeListSearchResult,
	INodeType,
	INodeTypeDescription,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import type { Render } from './api';
import { call, download, waitForRender } from './api';

/** Time for sending a job, when the API is busy and the wait for the PDF is shorter. */
const SENDING_MS = 30_000;

export class Zorvy implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Zorvy',
		name: 'zorvy',
		icon: { light: 'file:../../icons/zorvy.svg', dark: 'file:../../icons/zorvy.dark.svg' },
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"] === "get" ? "Get PDF" : "Create PDF"}}',
		description: 'Make PDFs from your data with Zorvy templates',
		defaults: { name: 'Zorvy' },
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'zorvyApi', required: true }],
		properties: [
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Create PDF',
						value: 'create',
						action: 'Create PDF',
						description: 'Make a PDF from a template and your data',
					},
					{
						name: 'Get PDF',
						value: 'get',
						action: 'Get PDF',
						description: 'Retrieve a PDF that was started earlier',
					},
				],
				default: 'create',
			},
			{
				displayName: 'Template',
				name: 'template',
				type: 'resourceLocator',
				default: { mode: 'list', value: '' },
				required: true,
				description: 'The template that gives the PDF its look',
				displayOptions: { show: { operation: ['create'] } },
				modes: [
					{
						displayName: 'From List',
						name: 'list',
						type: 'list',
						typeOptions: { searchListMethod: 'searchTemplates', searchable: true },
					},
					{
						displayName: 'By ID',
						name: 'id',
						type: 'string',
						placeholder: 'e.g. tpl_sys_global_saas_invoice',
					},
				],
			},
			{
				displayName: 'Data',
				name: 'data',
				type: 'json',
				default: '={{ $json }}',
				required: true,
				description:
					"What goes into the PDF, with the template's field names. By default, the incoming item. To see an example, open the template in the Zorvy dashboard.",
				displayOptions: { show: { operation: ['create'] } },
			},
			{
				displayName: 'PDF ID',
				name: 'renderId',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'e.g. 0198c5d2-7b1e-7c3a-9f52-3d1f0a6b2c4e',
				description: "The ID that 'Create PDF' returned",
				displayOptions: { show: { operation: ['get'] } },
			},
			{
				displayName: 'Output',
				name: 'output',
				type: 'options',
				options: [
					{
						name: 'File',
						value: 'file',
						description: 'The PDF itself, to attach, upload or save in the next step',
					},
					{
						name: 'Link',
						value: 'link',
						description: 'A download link that works without signing in, for a limited time',
					},
				],
				default: 'file',
				required: true,
			},
			{
				displayName: 'Put Output File in Field',
				name: 'binaryPropertyName',
				type: 'string',
				default: 'data',
				required: true,
				hint: 'The name of the output binary field to put the file in',
				displayOptions: { show: { output: ['file'] } },
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add option',
				default: {},
				options: [
					{
						displayName: 'File Name',
						name: 'fileName',
						type: 'string',
						default: '',
						placeholder: 'e.g. invoice-1042.pdf',
						description: "Name of the output file. By default, the PDF's ID.",
						displayOptions: { show: { '/output': ['file'] } },
					},
					{
						displayName: 'Template Version',
						name: 'templateVersion',
						type: 'number',
						typeOptions: { minValue: 1, numberPrecision: 0 },
						default: 1,
						description:
							'Keep using this version when the template changes. By default, the newest.',
						displayOptions: { show: { '/operation': ['create'] } },
					},
					{
						displayName: 'Wait Time (Seconds)',
						name: 'waitTime',
						type: 'number',
						typeOptions: { minValue: 0, maxValue: 300, numberPrecision: 0 },
						default: 60,
						description:
							"How long to wait for the PDF. With 0, the node returns the ID at once, for 'Get PDF' to use later.",
					},
				],
			},
		],
	};

	methods = {
		listSearch: {
			async searchTemplates(
				this: ILoadOptionsFunctions,
				filter = '',
			): Promise<INodeListSearchResult> {
				const answer = await call(this, { path: '/v1/templates' }, Date.now() + 10_000);
				const wanted = filter.toLowerCase();
				const templates = (answer.templates as IDataObject[])
					.map((template) => ({
						own: template.kind !== 'system',
						value: String(template.id),
						name: String(template.name) + (template.kind === 'system' ? ' (built in)' : ''),
					}))
					.filter(({ name, value }) => name.toLowerCase().includes(wanted) || value === wanted)
					.sort((a, b) => Number(b.own) - Number(a.own) || a.name.localeCompare(b.name));
				return { results: templates.map(({ name, value }) => ({ name, value })) };
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const results: INodeExecutionData[] = [];
		// One after the other: if one fails, the rest are not made and not counted.
		for (let i = 0; i < items.length; i++) {
			try {
				results.push({ ...(await makeOne(this, i)), pairedItem: { item: i } });
			} catch (error) {
				if (this.continueOnFail()) {
					const { message, description } = error as NodeApiError;
					const json: IDataObject = { error: message };
					if (description) json.details = description;
					results.push({ json, pairedItem: { item: i } });
					continue;
				}
				// Both constructors hand back an error of their own kind as it is.
				if (error instanceof NodeOperationError) {
					throw new NodeOperationError(this.getNode(), error);
				}
				throw new NodeApiError(this.getNode(), error as JsonObject, { itemIndex: i });
			}
		}
		return [results];
	}
}

function readData(context: IExecuteFunctions, itemIndex: number): IDataObject {
	let data = context.getNodeParameter('data', itemIndex) as unknown;
	if (typeof data === 'string') {
		try {
			data = JSON.parse(data);
		} catch (error) {
			throw new NodeOperationError(context.getNode(), "'Data' is not valid JSON", {
				itemIndex,
				description: (error as Error).message,
			});
		}
	}
	if (data === null || typeof data !== 'object' || Array.isArray(data)) {
		throw new NodeOperationError(context.getNode(), "'Data' has to be one JSON object", {
			itemIndex,
			description: 'For several PDFs, send one item for each.',
		});
	}
	return data as IDataObject;
}

async function makeOne(context: IExecuteFunctions, itemIndex: number): Promise<INodeExecutionData> {
	const options = context.getNodeParameter('options', itemIndex, {}) as {
		fileName?: string;
		templateVersion?: number;
		waitTime?: number;
	};
	// An expression can give anything, so the bounds are kept here too.
	const asked = Number(options.waitTime ?? 60);
	const seconds = Number.isFinite(asked) ? Math.min(Math.max(asked, 0), 300) : 60;
	const start = Date.now();

	let id: string;
	if (context.getNodeParameter('operation', itemIndex) === 'create') {
		const template = context.getNodeParameter('template', itemIndex, '', {
			extractValue: true,
		}) as string;
		const body: IDataObject = {
			template_id: template.trim(),
			data: readData(context, itemIndex),
		};
		if (options.templateVersion) body.template_version = options.templateVersion;
		const accepted = await call(
			context,
			{
				method: 'POST',
				path: '/v1/renders',
				body,
				headers: { 'Idempotency-Key': randomUUID() },
			},
			start + Math.max(seconds * 1000, SENDING_MS),
			itemIndex,
		);
		id = String(accepted.id);
		if (seconds === 0) return { json: { id, status: 'queued' } };
	} else {
		id = String(context.getNodeParameter('renderId', itemIndex)).trim();
		if (!id) {
			throw new NodeOperationError(context.getNode(), "'PDF ID' is empty", { itemIndex });
		}
	}

	const render = await waitForRender(context, id, start + seconds * 1000, itemIndex);
	if (render.status === 'failed') {
		throw new NodeOperationError(
			context.getNode(),
			render.error_message ?? 'The PDF could not be made',
			{ itemIndex, description: `Code ${render.error_code}, PDF ID ${id}` },
		);
	}
	if (render.status !== 'succeeded') {
		if (seconds === 0) return { json: { id, status: render.status } };
		throw new NodeOperationError(
			context.getNode(),
			`The PDF was not ready after ${seconds} seconds`,
			{
				itemIndex,
				description: `It is still being made. Use 'Get PDF' with the ID ${id}, or a longer 'Wait Time'.`,
			},
		);
	}
	return await deliver(context, render, options.fileName, itemIndex);
}

async function deliver(
	context: IExecuteFunctions,
	render: Render,
	fileName: string | undefined,
	itemIndex: number,
): Promise<INodeExecutionData> {
	const { download_url: link } = render;
	if (!link) {
		throw new NodeOperationError(context.getNode(), 'This PDF has been deleted', {
			itemIndex,
			description: "Zorvy keeps PDFs for a limited time. Make it again with 'Create PDF'.",
		});
	}
	const json: IDataObject = {
		id: render.id,
		status: render.status,
		template_id: render.template_id,
		template_version: render.template_version,
		page_count: render.page_count,
		size_bytes: render.size_bytes,
		created_at: render.created_at,
		expires_at: render.expires_at,
	};
	if (context.getNodeParameter('output', itemIndex) === 'link') {
		return { json: { ...json, download_url: link } };
	}
	// Later steps may save the file under this name, so it must not be a path.
	const name = (fileName?.trim() || render.id).replace(/[\\/]/g, '-');
	const field = context.getNodeParameter('binaryPropertyName', itemIndex) as string;
	const bytes = await download(context, render, itemIndex);
	const file = await context.helpers.prepareBinaryData(
		bytes,
		/\.pdf$/i.test(name) ? name : `${name}.pdf`,
		'application/pdf',
	);
	return { json, binary: { [field]: file } };
}
