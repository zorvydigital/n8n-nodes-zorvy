import type {
	IAuthenticateGeneric,
	ICredentialTestRequest,
	ICredentialType,
	Icon,
	INodeProperties,
} from 'n8n-workflow';

export class ZorvyApi implements ICredentialType {
	name = 'zorvyApi';

	displayName = 'Zorvy API';

	icon: Icon = { light: 'file:../icons/zorvy.svg', dark: 'file:../icons/zorvy.dark.svg' };

	documentationUrl = 'https://github.com/zorvydigital/n8n-nodes-zorvy#credentials';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			description: "Create one in the Zorvy dashboard under 'API keys', with permission to render",
		},
		{
			displayName: 'API URL',
			name: 'baseUrl',
			type: 'string',
			required: true,
			default: 'https://api.zorvy.app',
			description: 'Address of the Zorvy API. Your key is sent to it.',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: { headers: { Authorization: '=Bearer {{$credentials.apiKey}}' } },
	};

	// Reading templates needs no permission. This does, so a key that cannot render fails here.
	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{$credentials.baseUrl.replace(new RegExp("/+$"), "")}}',
			url: '/v1/usage',
		},
	};
}
