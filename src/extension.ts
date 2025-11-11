import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import axios from 'axios';
import FormData from 'form-data';
import archiver from 'archiver';

interface SubmitProperties {
    submitURL: string;
    baseURL: string;
    courseKey: string;
    projectNumber: string;
    'authentication.type': string;
    [key: string]: string | undefined;
}

interface UserProperties {
    classAccount?: string;
    cvsAccount?: string;
    oneTimePassword?: string;
    [key: string]: string | undefined;
}

export function activate(context: vscode.ExtensionContext) {
    console.log('Course Project Manager is now active');

    // Create status bar button
    const statusBarButton = vscode.window.createStatusBarItem(
        vscode.StatusBarAlignment.Left,
        100
    );
    statusBarButton.command = 'umd-submit-server-extension.submitProject';
    statusBarButton.text = '$(cloud-upload) Submit Project';
    statusBarButton.tooltip = 'Submit project to server';
    
    // Show/hide button based on configuration and workspace
    const updateStatusBarVisibility = () => {
        const config = vscode.workspace.getConfiguration('umd-submit-server-extension');
        const showButton = config.get<boolean>('showSubmitButton', true);
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        
        if (showButton && workspaceFolder) {
            const projectPath = workspaceFolder.uri.fsPath;
            const hasSubmitFile = fs.existsSync(path.join(projectPath, '.submit')) ||
                                 fs.existsSync(path.join(projectPath, '_submit'));
            
            if (hasSubmitFile) {
                statusBarButton.show();
            } else {
                statusBarButton.hide();
            }
        } else {
            statusBarButton.hide();
        }
    };
    
    // Initial visibility check
    updateStatusBarVisibility();
    
    // Update when configuration changes
    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('umd-submit-server-extension.showSubmitButton')) {
                updateStatusBarVisibility();
            }
        })
    );
    
    // Update when workspace changes
    context.subscriptions.push(
        vscode.workspace.onDidChangeWorkspaceFolders(() => {
            updateStatusBarVisibility();
        })
    );

    // Register submit command
    let submitCommand = vscode.commands.registerCommand('umd-submit-server-extension.submitProject', async () => {
        await submitProject(context);
    });

    // Register enable/disable commands
    let enableCommand = vscode.commands.registerCommand('umd-submit-server-extension.enableSubmission', async () => {
        await toggleSubmission(true);
    });

    let disableCommand = vscode.commands.registerCommand('umd-submit-server-extension.disableSubmission', async () => {
        await toggleSubmission(false);
    });
    
    // Register toggle button command
    let toggleButtonCommand = vscode.commands.registerCommand('umd-submit-server-extension.toggleSubmitButton', async () => {
        const config = vscode.workspace.getConfiguration('umd-submit-server-extension');
        const currentValue = config.get<boolean>('showSubmitButton', true);
        await config.update('showSubmitButton', !currentValue, vscode.ConfigurationTarget.Global);
        
        vscode.window.showInformationMessage(
            `Submit button ${!currentValue ? 'enabled' : 'disabled'}`
        );
    });

    context.subscriptions.push(
        submitCommand, 
        enableCommand, 
        disableCommand,
        toggleButtonCommand,
        statusBarButton
    );
}

async function submitProject(context: vscode.ExtensionContext) {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    
    if (!workspaceFolder) {
        vscode.window.showErrorMessage('No workspace folder open');
        return;
    }

    const projectPath = workspaceFolder.uri.fsPath;
    
    // Check for .submit file (support both .submit and _submit)
    let submitFilePath = path.join(projectPath, '.submit');
    if (!fs.existsSync(submitFilePath)) {
        submitFilePath = path.join(projectPath, '_submit');
    }
    
    if (!fs.existsSync(submitFilePath)) {
        vscode.window.showErrorMessage(
            'No .submit or _submit file found. Download one from your submit server.'
        );
        return;
    }

    // Save all dirty files
    const saved = await vscode.workspace.saveAll();
    if (!saved) {
        vscode.window.showWarningMessage('Please save all files before submitting');
        return;
    }

    try {
        // Load properties
        const submitProps = loadProperties(submitFilePath);
        let userProps = await getUserProperties(projectPath, submitProps);

        // Collect files for submission
        const filesToSubmit = await findFilesForSubmission(projectPath);
        
        if (filesToSubmit.length === 0) {
            const response = await vscode.window.showWarningMessage(
                'No files found to submit. This might be due to ignore filters.',
                'Show Debug Info',
                'Continue Anyway'
            );
            
            if (response === 'Show Debug Info') {
                vscode.window.showInformationMessage(
                    `Project path: ${projectPath}\n` +
                    `Files in project: Check if src/, bin/ folders exist\n` +
                    `Check .submitIgnore and _submitIgnore files`
                );
            }
            return;
        }

        vscode.window.showInformationMessage(`Found ${filesToSubmit.length} files to submit`);

        // Create zip file
        const zipBuffer = await createZipFile(projectPath, filesToSubmit);

        // Submit to server
        await submitToServer(submitProps, userProps, zipBuffer);

        vscode.window.showInformationMessage(
            `Project ${submitProps.projectNumber} submitted successfully!`
        );

    } catch (error: any) {
        vscode.window.showErrorMessage(`Submission failed: ${error.message}`);
        console.error('Submission error:', error);
    }
}

function loadProperties(filePath: string): SubmitProperties {
    const content = fs.readFileSync(filePath, 'utf8');
    const props: Record<string, string> = {};
    
    content.split('\n').forEach((line: string) => {
        line = line.trim();
        if (line && !line.startsWith('#')) {
            const [key, ...valueParts] = line.split('=');
            if (key && valueParts.length > 0) {
                props[key.trim()] = valueParts.join('=').trim();
            }
        }
    });
    
    return props as SubmitProperties;
}

async function getUserProperties(projectPath: string, submitProps: SubmitProperties): Promise<UserProperties> {
    // Support both .submitUser and _submitUser
    let userFilePath = path.join(projectPath, '.submitUser');
    if (!fs.existsSync(userFilePath)) {
        userFilePath = path.join(projectPath, '_submitUser');
    }
    
    let userProps: UserProperties = {};
    if (fs.existsSync(userFilePath)) {
        userProps = loadProperties(userFilePath) as UserProperties;
    }

    // Check if we need to authenticate
    if (!userProps.classAccount && !userProps.cvsAccount) {
        const authType = submitProps['authentication.type'];
        
        if (authType === 'ldap') {
            userProps = await authenticateLDAP(projectPath, submitProps);
        } else if (authType === 'cas') {
            // CAS is similar to OpenID
            userProps = await authenticateOpenID(projectPath, submitProps);
        } else {
            userProps = await authenticateOpenID(projectPath, submitProps);
        }
    }

    return userProps;
}

async function authenticateLDAP(projectPath: string, submitProps: SubmitProperties): Promise<UserProperties> {
    const username = await vscode.window.showInputBox({
        prompt: 'Enter your DirectoryID username',
        placeHolder: 'username'
    });

    if (!username) {
        throw new Error('Authentication cancelled');
    }

    const password = await vscode.window.showInputBox({
        prompt: 'Enter your password',
        password: true
    });

    if (!password) {
        throw new Error('Authentication cancelled');
    }

    // Get one-time password from server
    const response = await axios.post(
        `${submitProps.baseURL}/eclipse/NegotiateOneTimePassword`,
        new URLSearchParams({
            loginName: username,
            password: password,
            courseKey: submitProps.courseKey,
            projectNumber: submitProps.projectNumber,
            submitClientVersion: getExtensionVersion()
        }),
        { timeout: 5000 }
    );

    if (response.status !== 200) {
        throw new Error('Authentication failed: ' + response.data);
    }

    // Parse response and save to .submitUser
    const userProps = parsePropertiesString(response.data);
    const userFilePath = path.join(projectPath, '.submitUser');
    fs.writeFileSync(userFilePath, response.data);

    return userProps;
}

async function authenticateOpenID(projectPath: string, submitProps: SubmitProperties): Promise<UserProperties> {
    const url = `${submitProps.baseURL}/view/submitStatus.jsp?courseKey=${submitProps.courseKey}&projectNumber=${encodeURIComponent(submitProps.projectNumber)}`;
    
    vscode.window.showInformationMessage(
        'Opening browser to get submission credentials...',
        'Open Browser'
    ).then((selection: string | undefined) => {
        if (selection === 'Open Browser') {
            vscode.env.openExternal(vscode.Uri.parse(url));
        }
    });

    const userData = await vscode.window.showInputBox({
        prompt: 'Enter the submission data from the submit server webpage',
        placeHolder: 'classAccount;oneTimePassword'
    });

    if (!userData) {
        throw new Error('Authentication cancelled');
    }

    // Validate data
    const checksum = parseInt(userData.substring(userData.length - 1), 16);
    const dataWithoutChecksum = userData.substring(0, userData.length - 1);
    const hash = hashCode(dataWithoutChecksum) & 0xF;

    if (checksum !== hash) {
        throw new Error('Invalid submission data. Please copy it exactly from the webpage.');
    }

    const [classAccount, oneTimePassword] = dataWithoutChecksum.split(';');
    
    if (!classAccount || !oneTimePassword) {
        throw new Error('Invalid submission data format');
    }

    const userPropsContent = `classAccount=${classAccount}\noneTimePassword=${oneTimePassword}\n`;
    const userFilePath = path.join(projectPath, '.submitUser');
    fs.writeFileSync(userFilePath, userPropsContent);

    return { classAccount, oneTimePassword };
}

function hashCode(str: string): number {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        const char = str.charCodeAt(i);
        hash = ((hash << 5) - hash) + char;
        hash = hash & hash;
    }
    return hash;
}

function parsePropertiesString(content: string): UserProperties {
    const props: Record<string, string> = {};
    content.split('\n').forEach((line: string) => {
        line = line.trim();
        if (line && !line.startsWith('#')) {
            const [key, ...valueParts] = line.split('=');
            if (key && valueParts.length > 0) {
                props[key.trim()] = valueParts.join('=').trim();
            }
        }
    });
    return props as UserProperties;
}

async function findFilesForSubmission(projectPath: string): Promise<string[]> {
    const ignoreFilter = loadIgnoreFilter(projectPath);
    const includeFiles = loadIncludeFilter(projectPath);
    
    const allFiles: string[] = [];
    
    function scanDirectory(dir: string) {
        const items = fs.readdirSync(dir);
        
        for (const item of items) {
            const fullPath = path.join(dir, item);
            const relativePath = path.relative(projectPath, fullPath);
            
            if (shouldIgnore(fullPath, ignoreFilter)) {
                continue;
            }
            
            const stat = fs.statSync(fullPath);
            
            if (stat.isDirectory()) {
                scanDirectory(fullPath);
            } else if (stat.isFile()) {
                allFiles.push(relativePath);
            }
        }
    }
    
    scanDirectory(projectPath);
    
    // Add explicitly included files
    includeFiles.forEach(file => {
        const fullPath = path.join(projectPath, file);
        if (fs.existsSync(fullPath)) {
            const relativePath = path.relative(projectPath, fullPath);
            if (!allFiles.includes(relativePath)) {
                allFiles.push(relativePath);
            }
        }
    });
    
    return allFiles;
}

function loadIgnoreFilter(projectPath: string): string[] {
    // Less aggressive defaults - don't ignore common source files
    const ignoreDefaults = [
        'node_modules', '.vscode', '.idea', '.eclipse',
        '.DS_Store', 'Thumbs.db',
        '.git', '.svn', '.hg', 'CVS',
        '*.pyc', '*.pyo', '__pycache__',
        '.submitUser', '_submitUser'  // Don't submit credentials
    ];
    
    // Check for both .submitIgnore and _submitIgnore
    let ignoreFilePath = path.join(projectPath, '.submitIgnore');
    if (!fs.existsSync(ignoreFilePath)) {
        ignoreFilePath = path.join(projectPath, '_submitIgnore');
    }
    
    if (fs.existsSync(ignoreFilePath)) {
        const content = fs.readFileSync(ignoreFilePath, 'utf8');
        const customPatterns = content.split('\n')
            .map((line: string) => line.trim())
            .filter((line: string) => line && !line.startsWith('#'));
        return [...ignoreDefaults, ...customPatterns];
    }
    
    return ignoreDefaults;
}

function loadIncludeFilter(projectPath: string): string[] {
    // Check for both .submitInclude and _submitInclude
    let includeFilePath = path.join(projectPath, '.submitInclude');
    if (!fs.existsSync(includeFilePath)) {
        includeFilePath = path.join(projectPath, '_submitInclude');
    }
    
    if (fs.existsSync(includeFilePath)) {
        const content = fs.readFileSync(includeFilePath, 'utf8');
        return content.split('\n')
            .map((line: string) => line.trim())
            .filter((line: string) => line && !line.startsWith('#'));
    }
    return [];
}

function shouldIgnore(filePath: string, patterns: string[]): boolean {
    const basename = path.basename(filePath);
    
    for (const pattern of patterns) {
        // Convert glob pattern to regex
        let regex = pattern
            .replace(/\./g, '\\.')
            .replace(/\*/g, '.*')
            .replace(/\?/g, '.');
        
        if (new RegExp(`^${regex}$`).test(basename)) {
            return true;
        }
        
        // Also check full path
        if (filePath.includes(pattern.replace(/\*/g, ''))) {
            return true;
        }
    }
    
    return false;
}

async function createZipFile(projectPath: string, files: string[]): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        const archive = archiver('zip', { zlib: { level: 9 } });
        
        archive.on('data', (chunk: Buffer) => chunks.push(chunk));
        archive.on('end', () => resolve(Buffer.concat(chunks)));
        archive.on('error', reject);
        
        for (const file of files) {
            const fullPath = path.join(projectPath, file);
            if (fs.existsSync(fullPath)) {
                archive.file(fullPath, { name: file });
            }
        }
        
        archive.finalize();
    });
}

async function submitToServer(
    submitProps: SubmitProperties,
    userProps: UserProperties,
    zipBuffer: Buffer
): Promise<void> {
    const form = new FormData();
    
    // Add all properties except submitURL
    const allProps: Record<string, string | undefined> = { ...submitProps, ...userProps };
    for (const [key, value] of Object.entries(allProps)) {
        if (key !== 'submitURL' && value !== undefined && value !== null) {
            form.append(key, value);
        }
    }
    
    // Add metadata
    form.append('cvstagTimestamp', `t${Date.now()}`);
    form.append('submitClientTool', 'VSCodeExtension');
    form.append('submitClientVersion', getExtensionVersion());
    
    // Add zip file
    form.append('submittedFiles', zipBuffer, {
        filename: 'submit.zip',
        contentType: 'application/zip'
    });
    
    const response = await axios.post(submitProps.submitURL, form, {
        headers: form.getHeaders(),
        timeout: 30000
    });
    
    if (response.status !== 200) {
        throw new Error(`Server returned status ${response.status}: ${response.statusText}`);
    }
}

function getExtensionVersion(): string {
    // Try to find the extension by checking all extensions
    // This works regardless of publisher name
    const allExtensions = vscode.extensions.all;
    const thisExtension = allExtensions.find(ext => 
        ext.id.includes('umd-submit-server-extension')
    );
    
    if (thisExtension) {
        return thisExtension.packageJSON.version || '1.0.0';
    }
    
    // Fallback version
    return '1.0.0';
}

async function toggleSubmission(enable: boolean): Promise<void> {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    
    if (!workspaceFolder) {
        vscode.window.showErrorMessage('No workspace folder open');
        return;
    }

    const projectPath = workspaceFolder.uri.fsPath;
    const submitFilePath = path.join(projectPath, '.submit');
    
    if (!fs.existsSync(submitFilePath)) {
        vscode.window.showWarningMessage(
            'No .submit file found. Download one from your submit server to enable submission.'
        );
        return;
    }

    if (enable) {
        vscode.window.showInformationMessage('Course project submission is enabled for this workspace');
    } else {
        vscode.window.showInformationMessage('Course project submission is disabled for this workspace');
    }
}

export function deactivate() {}