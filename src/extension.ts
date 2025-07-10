import axios from 'axios';
import { exec } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import * as vscode from 'vscode';

const execAsync = promisify(exec);

// Claude API configuration
const CLAUDE_API_ENDPOINT = 'https://api.anthropic.com/v1/messages';
const DEFAULT_MODEL = 'claude-3-7-sonnet-20250219';

// Global variables
let suggestionStatusBarItem: vscode.StatusBarItem;
let debounceTimer: NodeJS.Timeout | null = null;
let inlineCompletionProvider: vscode.Disposable | null = null;

export function activate(context: vscode.ExtensionContext) {
	console.log('Claude Code Predictor is now active');

	// Create enhanced status bar item
	suggestionStatusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
	suggestionStatusBarItem.name = "Claude AI";
	suggestionStatusBarItem.tooltip = "Claude Code Predictor";
	context.subscriptions.push(suggestionStatusBarItem);

	// Register the inline completion provider permanently
	const permanentInlineProvider = vscode.languages.registerInlineCompletionItemProvider(
		{ scheme: 'file' },
		{
			provideInlineCompletionItems: async (document, position, context, token) => {
				// This provider doesn't generate its own completions
				// It's just here to enable the inline completion UI
				return { items: [] };
			}
		}
	);
	context.subscriptions.push(permanentInlineProvider);

	// Register command to manually trigger suggestions
	let disposable = vscode.commands.registerCommand('claudeCodePredictor.getSuggestions', async () => {
		await provideSuggestions();
	});
	context.subscriptions.push(disposable);

	// Register command to set API key
	let setApiKeyDisposable = vscode.commands.registerCommand('claudeCodePredictor.setApiKey', async () => {
		await setApiKey();
	});
	context.subscriptions.push(setApiKeyDisposable);

	// Register for text document changes
	context.subscriptions.push(
		vscode.workspace.onDidChangeTextDocument(event => {
			const config = vscode.workspace.getConfiguration('claudeCodePredictor');
			const autoSuggest = config.get<boolean>('autoSuggest') || false;

			if (autoSuggest && event.contentChanges.length > 0) {
				// Only trigger on significant changes (added a character or line)
				const change = event.contentChanges[0];
				// Check if change ends with a meaningful character like ., (, {, etc.
				const meaningfulChange = /[.({:;=>\[\]]$/.test(change.text);

				// Trigger on new line or meaningful character
				if (change.text.includes('\n') || meaningfulChange) {
					debounceProvideSuggestions();
				}
			}
		})
	);

	// Register completion provider
	const completionProvider = vscode.languages.registerCompletionItemProvider(
		{ scheme: 'file' },
		{
			provideCompletionItems: async (document, position) => {
				const config = vscode.workspace.getConfiguration('claudeCodePredictor');
				const autoSuggest = config.get<boolean>('autoSuggest') || false;

				// Only provide completion items when auto-suggest is disabled
				// When auto-suggest is enabled, we'll use the inline-suggestion feature
				if (!autoSuggest) {
					return await generateCompletionItems(document, position);
				}

				return [];
			}
		},
		'.' // Trigger on dot
	);
	context.subscriptions.push(completionProvider);

	// Check for API key on startup
	checkApiKey();
}

async function generateCompletionItems(document: vscode.TextDocument, position: vscode.Position): Promise<vscode.CompletionItem[] | undefined> {
	// Get API key
	const apiKey = await checkApiKey();
	if (!apiKey) {
		return undefined;
	}

	// Get context from the current file
	const config = vscode.workspace.getConfiguration('claudeCodePredictor');
	const contextLines = config.get<number>('contextLines') || 20;
	const startLine = Math.max(0, position.line - contextLines);
	const range = new vscode.Range(
		new vscode.Position(startLine, 0),
		position
	);
	const context = document.getText(range);

	// Get file extension and determine language
	const fileExtension = document.fileName.split('.').pop() || '';
	const language = mapExtensionToLanguage(fileExtension);

	// Get current indentation level
	const currentLine = document.lineAt(position.line).text;
	const indentation = currentLine.match(/^(\s*)/)?.[1] || '';

	try {
		// Generate prediction
		const prediction = await generatePrediction(context, language, indentation, apiKey);

		if (!prediction || prediction.trim().length === 0) {
			return undefined;
		}

		// Create completion items
		const completionItems: vscode.CompletionItem[] = [];

		// Split prediction into lines for multiple suggestions
		const predictionLines = prediction.split('\n');
		const firstLine = predictionLines[0].trim();

		// Create a completion item for the whole prediction
		const fullPrediction = new vscode.CompletionItem('Claude: Complete suggestion');
		fullPrediction.insertText = new vscode.SnippetString(prediction);
		fullPrediction.detail = 'Claude AI - Full suggestion';
		fullPrediction.documentation = new vscode.MarkdownString(
			'```' + language + '\n' + prediction + '\n```'
		);
		fullPrediction.kind = vscode.CompletionItemKind.Snippet;
		fullPrediction.sortText = '0'; // Ensure it appears first

		completionItems.push(fullPrediction);

		// Add the first line as a simpler suggestion
		if (firstLine.length > 0) {
			const firstLineItem = new vscode.CompletionItem('Claude: ' + firstLine);
			firstLineItem.insertText = new vscode.SnippetString(firstLine);
			firstLineItem.detail = 'Claude AI suggestion';
			firstLineItem.kind = vscode.CompletionItemKind.Text;
			firstLineItem.sortText = '1';

			completionItems.push(firstLineItem);
		}

		return completionItems;
	} catch (error) {
		console.error('Error generating completion items:', error);
		return undefined;
	}
}

function debounceProvideSuggestions() {
	const config = vscode.workspace.getConfiguration('claudeCodePredictor');
	const debounceTime = config.get<number>('debounceTime') || 500;

	if (debounceTimer) {
		clearTimeout(debounceTimer);
		debounceTimer = null;
	}

	debounceTimer = setTimeout(async () => {
		await provideSuggestions();
	}, debounceTime);
}

async function checkApiKey(): Promise<string> {
	// Load API key from settings
	const config = vscode.workspace.getConfiguration('claudeCodePredictor');
	let apiKey = config.get<string>('apiKey') || '';

	// If API key isn't set, prompt the user
	if (!apiKey) {
		const result = await vscode.window.showInformationMessage(
			'Claude Code Predictor needs an API key to function. Would you like to set it now?',
			'Yes', 'Later'
		);

		if (result === 'Yes') {
			apiKey = await setApiKey();
		}
	}

	return apiKey;
}

async function setApiKey(): Promise<string> {
	const config = vscode.workspace.getConfiguration('claudeCodePredictor');
	const newApiKey = await vscode.window.showInputBox({
		prompt: 'Enter your Anthropic Claude API key',
		password: true,
		placeHolder: 'sk-ant-api...',
		validateInput: (value) => {
			if (!value || !value.startsWith('sk-ant-')) {
				return 'Please enter a valid Anthropic API key (starts with sk-ant-)';
			}
			return null;
		}
	});

	if (newApiKey) {
		// Save API key to settings
		await config.update('apiKey', newApiKey, vscode.ConfigurationTarget.Global);
		vscode.window.showInformationMessage('API key saved successfully!');
		return newApiKey;
	}

	return '';
}

// Helper functions for status bar updates
function startLoading() {
	// Use the sync~spin icon for loading animation
	suggestionStatusBarItem.text = "$(sync~spin) Claude: Generating...";
	suggestionStatusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
	suggestionStatusBarItem.show();
}

function showSuccess(message: string) {
	suggestionStatusBarItem.text = `$(check) Claude: ${message}`;
	suggestionStatusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.prominentBackground');
	setTimeout(() => {
		// Reset and hide after 3 seconds
		suggestionStatusBarItem.backgroundColor = undefined;
		suggestionStatusBarItem.hide();
	}, 3000);
}

function showError(message: string) {
	suggestionStatusBarItem.text = `$(error) Claude: ${message}`;
	suggestionStatusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
	setTimeout(() => {
		// Reset and hide after 5 seconds (longer for errors)
		suggestionStatusBarItem.backgroundColor = undefined;
		suggestionStatusBarItem.hide();
	}, 5000);
}

// Function to register and update the inline completion provider
function updateInlineCompletionProvider(prediction: string) {
	// Dispose of any existing provider
	if (inlineCompletionProvider) {
		inlineCompletionProvider.dispose();
		inlineCompletionProvider = null;
	}

	// Create a new provider with the current prediction
	inlineCompletionProvider = vscode.languages.registerInlineCompletionItemProvider(
		{ scheme: 'file' },
		{
			provideInlineCompletionItems: (document, position, context, token) => {
				const items = [
					new vscode.InlineCompletionItem(prediction, new vscode.Range(position, position))
				];
				return { items };
			}
		}
	);

	// Immediately trigger the ghost text display
	vscode.commands.executeCommand('editor.action.inlineSuggest.trigger');
}

async function provideSuggestions() {
	const editor = vscode.window.activeTextEditor;
	if (!editor) {
		return;
	}

	// Get API key
	const apiKey = await checkApiKey();
	if (!apiKey) {
		// Don't show a warning, just silently return
		return;
	}

	const document = editor.document;
	const position = editor.selection.active;

	// Skip if not in a supported file type
	const fileExtension = document.fileName.split('.').pop() || '';
	const language = mapExtensionToLanguage(fileExtension);
	if (language === 'text') {
		return;
	}

	// Get context from the current file
	const config = vscode.workspace.getConfiguration('claudeCodePredictor');
	const contextLines = config.get<number>('contextLines') || 20;
	const startLine = Math.max(0, position.line - contextLines);
	const range = new vscode.Range(
		new vscode.Position(startLine, 0),
		position
	);
	const context = document.getText(range);

	// Get current indentation level
	const currentLine = document.lineAt(position.line).text;
	const indentation = currentLine.match(/^(\s*)/)?.[1] || '';

	// Update status bar with loading indicator
	startLoading();

	try {
		// Generate the prediction
		const prediction = await generatePrediction(context, language, indentation, apiKey);

		if (prediction && prediction.trim().length > 0) {
			// Update the inline completion provider with the new prediction
			updateInlineCompletionProvider(prediction);

			// Show success message
			showSuccess("Suggestion ready");
		} else {
			showError("No suggestion");
		}
	} catch (error: any) {
		console.error('Error generating prediction:', error);
		showError(error.message ? `${error.message}` : "Failed to generate suggestion");

		if (error.message) {
			vscode.window.showErrorMessage(`Claude prediction error: ${error.message}`);
		} else {
			vscode.window.showErrorMessage('Failed to generate code prediction');
		}
	}
}

async function generatePrediction(
	context: string,
	language: string,
	indentation: string,
	apiKey: string
): Promise<string> {
	// Get configuration
	const config = vscode.workspace.getConfiguration('claudeCodePredictor');
	const useLocalClaude = config.get<boolean>('useClaudeCodeCLI') || false;

	// Use Claude Code CLI if available and enabled, otherwise use API
	if (useLocalClaude && await isClaudeCodeInstalled()) {
		return await predictWithClaudeCodeCLI(context, language);
	} else {
		return await predictWithClaudeAPI(context, language, indentation, apiKey);
	}
}

async function isClaudeCodeInstalled(): Promise<boolean> {
	try {
		await execAsync('claude-code --version');
		return true;
	} catch (error) {
		return false;
	}
}

async function predictWithClaudeCodeCLI(
	context: string,
	language: string
): Promise<string> {
	try {
		// Save context to a temporary file
		const tempDir = path.join(os.tmpdir(), 'claude-code-predictor');
		if (!fs.existsSync(tempDir)) {
			fs.mkdirSync(tempDir, { recursive: true });
		}

		const tempFilePath = path.join(tempDir, `context.${language}`);
		fs.writeFileSync(tempFilePath, context);

		// Create a prompt for Claude Code
		const promptPath = path.join(tempDir, 'prompt.txt');
		fs.writeFileSync(promptPath, `Continue the code in ${tempFilePath}. Give only the code that would come next, no explanations or comments.`);

		// Run Claude Code CLI
		const { stdout } = await execAsync(`claude-code --prompt-file=${promptPath}`);
		return stdout.trim();
	} catch (error) {
		console.error('Claude Code CLI error:', error);
		throw error;
	}
}

// Map file extensions to language identifiers
function mapExtensionToLanguage(extension: string): string {
	const extensionMap: Record<string, string> = {
		'js': 'javascript',
		'jsx': 'javascriptreact',
		'ts': 'typescript',
		'tsx': 'typescriptreact',
		'py': 'python',
		'java': 'java',
		'c': 'c',
		'cpp': 'cpp',
		'h': 'c',
		'hpp': 'cpp',
		'cs': 'csharp',
		'go': 'go',
		'rb': 'ruby',
		'php': 'php',
		'html': 'html',
		'css': 'css',
		'scss': 'scss',
		'less': 'less',
		'json': 'json',
		'md': 'markdown',
		'rs': 'rust',
		'swift': 'swift',
		'kt': 'kotlin',
		'sh': 'shell',
		'bash': 'shell',
		'zsh': 'shell',
		'yaml': 'yaml',
		'yml': 'yaml',
		'sql': 'sql',
		'r': 'r',
		'dart': 'dart'
	};

	return extensionMap[extension.toLowerCase()] || 'text';
}

async function predictWithClaudeAPI(
	context: string,
	language: string,
	indentation: string,
	apiKey: string
): Promise<string> {
	const config = vscode.workspace.getConfiguration('claudeCodePredictor');
	const model = config.get<string>('model') || DEFAULT_MODEL;
	const maxTokens = config.get<number>('maxTokens') || 1000;
	const temperature = config.get<number>('temperature') || 0.1;

	// Craft a system prompt for Claude
	const systemPrompt = `You are an expert programming assistant specializing in ${language}.
Your task is to predict what code comes next based on the provided context.
Only respond with the predicted code, no explanations, no markdown formatting, no extra comments.
Keep the same indentation style and formatting as the original code.
The code should be high quality, follow best practices for ${language}, and be directly usable.`;

	// Craft a user prompt for Claude
	const userPrompt = `Here is my code in ${language}. Based on this code context, please predict what code I would write next. Give me ONLY the code that should follow, no explanations:

\`\`\`${language}
${context}
\`\`\`

The next part of the code should continue from here, maintaining the same style, standards, and indentation.`;

	const maxRetries = 3;
	let attempt = 0;
	let backoffTime = 1000; // Start with 1 second

	while (attempt < maxRetries) {
		try {
			const response = await axios.post(
				CLAUDE_API_ENDPOINT,
				{
					model: model,
					max_tokens: maxTokens,
					temperature: temperature,
					system: systemPrompt,
					messages: [
						{ role: "user", content: userPrompt }
					]
				},
				{
					headers: {
						'Content-Type': 'application/json',
						'X-Api-Key': apiKey,
						'anthropic-version': '2023-06-01'
					},
					timeout: 30000 // 30 second timeout
				}
			);

			// Extract the prediction from Claude's response
			const prediction = response.data.content[0].text || '';

			// Clean the prediction
			return formatPrediction(prediction, indentation);
		} catch (error: any) {
			if (error.response) {
				// API returned error response
				const status = error.response.status;
				const errorData = error.response.data;

				if (status === 429) {
					// Rate limit error, implement exponential backoff
					const retryAfter = parseInt(error.response.headers['retry-after'] || '2', 10);
					console.warn(`Rate limited. Retrying after ${retryAfter} seconds...`);

					// Wait for retry-after time or use exponential backoff
					await new Promise(resolve => setTimeout(resolve, retryAfter * 1000 || backoffTime));
					backoffTime *= 2; // Exponential backoff
					attempt++;
				} else if (status === 401) {
					// Authentication error
					throw new Error('Invalid API key. Please check your Claude API key.');
				} else if (status === 400) {
					// Bad request
					throw new Error(`Bad request: ${errorData.error?.message || 'Unknown error'}`);
				} else {
					// Other API errors
					throw new Error(`Claude API error (${status}): ${errorData.error?.message || 'Unknown error'}`);
				}
			} else if (error.request) {
				// Network error
				throw new Error('Network error: Unable to reach Claude API. Please check your internet connection.');
			} else {
				// Other errors
				throw error;
			}
		}
	}

	throw new Error('Failed to generate code prediction after multiple attempts due to rate limiting.');
}

function formatPrediction(prediction: string, indentation: string): string {
	// Remove any markdown code blocks and language identifiers if present
	let cleanedPrediction = prediction.replace(/```[\w]*\n?|```$/g, '');

	// Remove any "I'll continue the code:" or similar prefixes
	cleanedPrediction = cleanedPrediction.replace(/^(Here's the next part|I'll continue|continuing from where you left off|the next part would be).*?\n/i, '');

	// Split into lines for processing
	const lines = cleanedPrediction.split('\n');

	// Process based on the number of lines
	if (lines.length === 0) {
		return '';
	} else if (lines.length === 1) {
		// If single line, just return it
		return lines[0];
	} else {
		// For multi-line, handle indentation
		const firstLineIndent = lines[0].match(/^(\s*)/)?.[1] || '';

		// Calculate the common indentation level of non-empty lines
		const nonEmptyLines = lines.filter(line => line.trim().length > 0);
		let commonIndent = '';

		if (nonEmptyLines.length > 0) {
			// Find the minimum indentation across all non-empty lines
			const indentLengths = nonEmptyLines
				.map(line => line.match(/^(\s*)/)?.[1] || '')
				.filter(indent => indent.length > 0);

			if (indentLengths.length > 0) {
				commonIndent = indentLengths.reduce((min, current) =>
					current.length < min.length ? current : min
				);
			}
		}

		// Process each line
		if (commonIndent) {
			// Remove common indentation and apply current editor indentation
			return lines.map(line => {
				if (line.startsWith(commonIndent)) {
					return indentation + line.substring(commonIndent.length);
				}
				return indentation + line;
			}).join('\n');
		} else {
			// Just apply the current indentation to each line
			return lines.map(line => indentation + line).join('\n');
		}
	}
}

export function deactivate() {
	// Clean up any resources
	if (debounceTimer) {
		clearTimeout(debounceTimer);
		debounceTimer = null;
	}

	if (suggestionStatusBarItem) {
		suggestionStatusBarItem.dispose();
	}

	if (inlineCompletionProvider) {
		inlineCompletionProvider.dispose();
	}
}