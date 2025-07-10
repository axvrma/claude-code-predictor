import { exec } from 'child_process';
import * as os from 'os';
import { promisify } from 'util';
import * as vscode from 'vscode';

const execAsync = promisify(exec);

export async function setupClaudeCode(context: vscode.ExtensionContext): Promise<void> {
  const result = await vscode.window.showInformationMessage(
    'This will help you set up Claude Code CLI for local code predictions. Continue?',
    'Yes', 'No'
  );

  if (result !== 'Yes') {
    return;
  }

  // Check if Claude Code is already installed
  try {
    const { stdout } = await execAsync('claude-code --version');
    vscode.window.showInformationMessage(`Claude Code is already installed: ${stdout.trim()}`);

    // Enable the use of Claude Code in settings
    const config = vscode.workspace.getConfiguration('claudeCodePredictor');
    await config.update('useClaudeCodeCLI', true, vscode.ConfigurationTarget.Global);

    vscode.window.showInformationMessage('Claude Code CLI is now enabled for code predictions.');
    return;
  } catch (error) {
    // Not installed, guide the user through installation
  }

  // Open setup guide webview panel
  const panel = vscode.window.createWebviewPanel(
    'claudeCodeSetup',
    'Claude Code CLI Setup Guide',
    vscode.ViewColumn.One,
    {
      enableScripts: true
    }
  );

  panel.webview.html = getSetupGuideHtml();

  // Handle messages from webview
  panel.webview.onDidReceiveMessage(async message => {
    if (message.command === 'checkInstallation') {
      try {
        await execAsync('claude-code --version');
        panel.webview.postMessage({ command: 'installationStatus', status: 'success' });

        // Enable the use of Claude Code in settings
        const config = vscode.workspace.getConfiguration('claudeCodePredictor');
        await config.update('useClaudeCodeCLI', true, vscode.ConfigurationTarget.Global);
      } catch (error) {
        panel.webview.postMessage({ command: 'installationStatus', status: 'failed' });
      }
    }
  });
}

function getSetupGuideHtml(): string {
  const platform = os.platform();
  let installInstructions = '';

  if (platform === 'darwin') {
    // macOS
    installInstructions = `
    <h3>Install on macOS</h3>
    <p>Open Terminal and run:</p>
    <pre>curl -s https://install.anthropic.com/claude-code | sh</pre>
    `;
  } else if (platform === 'linux') {
    // Linux
    installInstructions = `
    <h3>Install on Linux</h3>
    <p>Open a terminal and run:</p>
    <pre>curl -s https://install.anthropic.com/claude-code | sh</pre>
    `;
  } else if (platform === 'win32') {
    // Windows
    installInstructions = `
    <h3>Install on Windows</h3>
    <p>Open PowerShell as Administrator and run:</p>
    <pre>iwr -useb https://install.anthropic.com/claude-code.ps1 | iex</pre>
    `;
  }

  return `<!DOCTYPE html>
  <html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Claude Code CLI Setup</title>
    <style>
      body {
        padding: 20px;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
        line-height: 1.5;
      }
      pre {
        background-color: #f6f6f6;
        padding: 10px;
        border-radius: 5px;
        overflow-x: auto;
      }
      .success {
        color: green;
        font-weight: bold;
      }
      .error {
        color: red;
        font-weight: bold;
      }
      button {
        padding: 8px 16px;
        background-color: #007acc;
        color: white;
        border: none;
        border-radius: 4px;
        cursor: pointer;
        margin-top: 10px;
      }
      button:hover {
        background-color: #005999;
      }
    </style>
  </head>
  <body>
    <h2>Claude Code CLI Setup Guide</h2>
    <p>
      Claude Code is a command-line tool from Anthropic that lets you use Claude directly from your terminal.
      By installing it, you can use Claude for code predictions without making API calls.
    </p>

    ${installInstructions}

    <h3>Authentication</h3>
    <p>After installation, you'll need to authenticate with your Anthropic account:</p>
    <pre>claude-code auth login</pre>

    <p>This will open your browser to complete the authentication process.</p>

    <h3>Verify Installation</h3>
    <p>Once installed, check if Claude Code is working:</p>
    <pre>claude-code --version</pre>

    <div id="status"></div>

    <button id="checkButton">Check Installation</button>

    <script>
      const vscode = acquireVsCodeApi();

      document.getElementById('checkButton').addEventListener('click', () => {
        document.getElementById('status').innerHTML = '<p>Checking installation...</p>';
        vscode.postMessage({ command: 'checkInstallation' });
      });

      window.addEventListener('message', event => {
        const message = event.data;
        if (message.command === 'installationStatus') {
          if (message.status === 'success') {
            document.getElementById('status').innerHTML = '<p class="success">✅ Claude Code is successfully installed and ready to use!</p>';
          } else {
            document.getElementById('status').innerHTML = '<p class="error">❌ Claude Code is not installed or not properly configured.</p>';
          }
        }
      });
    </script>
  </body>
  </html>`;
}