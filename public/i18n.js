(function () {
  const STORAGE_KEY = 'deploypages.lang';

  const dict = {
    zh: {
      'common.docs': '文档',
      'common.cancel': '取消',
      'common.create': '创建',
      'common.copy': '复制',
      'common.copied': '已复制',
      'common.logout': '退出',
      'common.networkError': '网络错误，请重试',
      'common.email': '邮箱',
      'common.password': '密码',
      'common.switchToEn': '切换到英文',
      'common.switchToZh': '切换到中文',
      'common.tagline': 'DeployPages 接管构建、部署与域名分配，让 AI 生成的代码在几分钟内成为可访问的线上应用。',

      'login.title': '登录 - DeployPages',
      'login.headline': 'AI 应用分钟级上线',
      'login.feature0': '将 AI 生成的 HTML、React/Vue/Vite 构建产物一键发布',
      'login.feature1': '兼容主流 AI 编程与应用生成工具',
      'login.feature2': 'Skills / MCP 注入部署能力',
      'login.feature3': '新项目自动获得子域名与 HTTPS',
      'login.h1': '登录',
      'login.passwordPlaceholder': '输入密码',
      'login.submit': '登录',
      'login.localToggle': '使用本地账号登录',
      'login.noAccount': '还没有账号？',
      'login.registerLink': '注册',
      'login.errorDefault': '登录失败',
      'login.ssoDivider': '或',
      'login.ssoButton': '使用 BBA-SSO 登录',
      'login.ssoError': 'SSO 登录失败，请重试',

      'register.title': '注册 - DeployPages',
      'register.h1': '注册',
      'register.subtitle': '创建您的账号，开始发布静态站点',
      'register.passwordPlaceholder': '设置密码',
      'register.passwordHint': '至少 6 个字符',
      'register.submit': '注册',
      'register.hasAccount': '已有账号？',
      'register.loginLink': '登录',
      'register.errorDefault': '注册失败',

      'console.title': '控制台 - DeployPages',
      'console.adminLink': '管理后台',
      'console.logout': '退出',
      'console.myApps': '我的应用',
      'console.createApp': '创建应用',
      'console.emptyApps': '暂无应用',
      'console.quota': '配额使用',
      'console.quotaApps': '应用',
      'console.quotaDisk': '磁盘',
      'console.emptyKeys': '暂无 API Key',
      'console.installSkill': 'AI Skill',
      'console.skillDesc': '把这句话粘贴给 AI Agent，即可自动安装 static-publish skill。',
      'console.createAppTitle': '创建应用',
      'console.createAppDesc': '填写应用信息以创建新站点',
      'console.slugHint': '小写字母开头，只能包含小写字母、数字和连字符',
      'console.titleLabel': '标题',
      'console.titlePlaceholder': '我的应用',
      'console.publishTitle': '发布新版本',
      'console.publishDesc': '上传 Zip 文件以发布新版本',
      'console.zipLabel': '选择 Zip 文件',
      'console.zipHint': '最大 50MB，解压后最大 200MB，最多 2000 个文件',
      'console.uploadPublish': '上传并发布',
      'console.dropzoneTitle': '拖放文件或 Zip 至此区域',
      'console.dropzoneOr': '或',
      'console.chooseFile': '选择文件',
      'console.chooseFolder': '选择文件夹',
      'console.sampleTemplate': '示例模板',
      'console.summaryMeta': '{count} 个文件 · {size}',
      'console.summarySkipped': '（已跳过 {count} 个隐藏文件）',
      'console.packing': '正在打包…',
      'console.packFailed': '打包失败，请重试',
      'console.errTooManyFiles': '文件数超过限制（最多 2000 个）',
      'console.errTooLarge': 'Zip 文件超过 50MB 限制',
      'console.errPackedTooLarge': '打包后的 Zip 超过 50MB 限制',
      'console.errExtractedTooLarge': '文件总大小超过解压上限 200MB',
      'console.errFileType': '存在不支持的文件类型：{name}',
      'console.errFolderDrop': '暂不支持拖放文件夹，请点击「选择文件夹」按钮上传',
      'console.rollbackTitle': '确认回滚',
      'console.rollbackPrefix': '确定要回滚到版本',
      'console.rollbackSuffix': '吗？当前版本将被替换。',
      'console.confirmRollback': '确认回滚',
      'console.deleteTitle': '确认删除',
      'console.deletePrefix': '确定要删除应用',
      'console.deleteSuffix': '吗？此操作不可撤销。',
      'console.delete': '删除',
      'console.rename': '重命名',
      'console.renameTitle': '重命名应用',
      'console.renameDesc': '修改应用标题或 Slug。修改 Slug 后访问地址将同步变更。',
      'console.confirmRename': '确认重命名',
      'console.renameFailed': '重命名失败',
      'console.revokeTitle': '确认撤销',
      'console.revokePrefix': '确定要撤销 API Key',
      'console.revokeSuffix': '吗？使用此 key 的 Agent 将无法继续访问。',
      'console.revoke': '撤销',
      'console.createKeyTitle': '创建 API Key',
      'console.createKeyDesc': '为 Agent 创建一个 API Key',
      'console.keyName': '名称',
      'console.keyNameHint': '用于标识此 key 的用途',
      'console.publish': '发布',
      'console.versions': '版本',
      'console.siteUrl': '访问地址',
      'console.emptyVersions': '暂无版本',
      'console.versionLabel': '版本',
      'console.current': '当前',
      'console.rollback': '回滚',
      'console.createFailed': '创建失败',
      'console.selectFile': '请选择文件',
      'console.publishSuccess': '发布成功！',
      'console.siteUrlLabel': '访问地址：',
      'console.uploadFailed': '上传失败',
      'console.rollbackFailed': '回滚失败',
      'console.deleteFailed': '删除失败',
      'console.logoutFailed': '退出失败，请重试',
      'console.revokeFailed': '撤销失败',

      'admin.title': '管理后台 - DeployPages',
      'admin.backToConsole': '返回控制台',
      'admin.pageTitle': '管理后台',
      'admin.pageDesc': '平台用户、应用与存储使用概览',
      'admin.statUsers': '用户总数',
      'admin.statApps': '应用总数',
      'admin.statVersions': '版本总数',
      'admin.statDisk': '磁盘占用',
      'admin.statNginx': 'Nginx 并发',
      'admin.allUsers': '所有用户',
      'admin.allApps': '所有应用',
      'admin.loading': '加载中...',
      'admin.adminRequired': '需要管理员权限',
      'admin.emptyUsers': '暂无用户',
      'admin.emptyApps': '暂无应用',
      'admin.thEmail': '邮箱',
      'admin.thRole': '角色',
      'admin.thApps': '应用数',
      'admin.thDisk': '磁盘用量',
      'admin.thRegistered': '注册时间',
      'admin.thTitle': '标题',
      'admin.thOwner': '所有者',
      'admin.thVersions': '版本数',
      'admin.thSize': '总大小',
      'admin.thStatus': '状态',
      'admin.thCreated': '创建时间',
      'admin.roleAdmin': '管理员',
      'admin.roleUser': '用户',
      'admin.published': '已发布',
      'admin.unpublished': '未发布',
      'admin.thActions': '操作',
      'admin.deleteApp': '删除',
      'admin.deleteAppConfirm': '确定要删除应用 "{slug}" 吗？其所有版本和站点文件将被永久删除。',
      'admin.deleteAppFailed': '删除失败，请重试',
      'admin.deleteUser': '删除',
      'admin.deleteUserConfirm': '确定要删除用户 "{email}" 吗？其所有应用、版本和站点文件将被永久删除。',
      'admin.deleteUserFailed': '删除失败，请重试',
      'admin.deleteUserSelf': '不能删除自己的账号',
      'admin.logoutFailed': '退出失败，请重试',

      'docs.title': '使用文档 - DeployPages',
      'docs.enterConsole': '进入控制台',
      'docs.h1': '3 分钟发布你的第一个页面',
      'docs.lede': 'DeployPages 支持上传 ZIP 压缩包，或通过 AI Agent Skill 发布静态页面，会自动分配可访问的 HTTPS 链接。',
      'docs.prepTitle': '发布前准备',
      'docs.prepDesc': '准备一个可以直接打开的静态站点，然后把文件打包成 ZIP。',
      'docs.prepNote1': 'ZIP 根目录需要包含 <code>index.html</code>，它会是站点的首页。如果 ZIP 里只有一个顶层文件夹，系统会自动展开。',
      'docs.prepNote2': '限制：ZIP 最大 50MB，解压后最大 200MB，最多 2000 个文件。仅支持静态文件（HTML、CSS、JS、图片、字体、音视频等），不支持 PHP、Node.js 等服务端代码。',
      'docs.methodsTitle': '两种发布方式',
      'docs.methodsDesc': '任选一种即可，发布完成后都会得到一个 HTTPS 访问地址。',
      'docs.method1Label': '方式一',
      'docs.method1Title': '网页上传 ZIP',
      'docs.method1Desc': '适合手动发布，无需安装任何工具。',
      'docs.method1Step1': '<strong>登录控制台</strong>',
      'docs.method1Step2': '<strong>创建应用</strong>：填写 Slug（站点标识，小写字母开头）和标题',
      'docs.method1Step3': '<strong>点击「发布」</strong>：在应用卡片中选择 ZIP 上传',
      'docs.method1Step4': '<strong>复制地址</strong>：上传完成后即可访问 <code>https://&lt;slug&gt;.&lt;平台域名&gt;</code>',
      'docs.method2Label': '方式二',
      'docs.method2Title': 'AI Agent Skill',
      'docs.method2Desc': '适合日常更新，让 AI Agent 自动构建并上传。',
      'docs.method2Step1': '<strong>安装 Skill</strong>：在控制台「AI Skill」卡片复制指令，粘贴给 AI Agent',
      'docs.method2Step2': '<strong>说一句话</strong>：「把这个项目发布到 DeployPages，slug 用 my-site」',
      'docs.method2Step3': '<strong>自动完成</strong>：Agent 会构建、打包并上传，返回访问地址',
      'docs.method2Step4': '<strong>再次更新</strong>：重复第 2 步即可，每次都会生成新版本',
      'docs.versionsTitle': '版本管理与回滚',
      'docs.versionsDesc': '每次发布都会生成一个新版本，旧版本始终保留。',
      'docs.versionStep1Title': '查看版本',
      'docs.versionStep1Desc': '在应用卡片点击「版本」，可以看到全部历史版本。',
      'docs.versionStep2Title': '一键回滚',
      'docs.versionStep2Desc': '选择目标版本点击「回滚」，立即生效，无需重新上传。',
      'docs.versionStep3Title': '继续发布',
      'docs.versionStep3Desc': '回滚不会删除任何版本，随时可以再次回到最新版本。',
      'docs.faqTitle': '常见问题',
      'docs.faqFrameworkQ': '框架构建指南',
      'docs.faqFrameworkA': '<p>如果你使用 React、Vue、Next.js 等现代前端框架开发网站，需要先「构建」项目，生成可以直接运行的静态文件，然后再上传。</p><h4>什么是「构建」？</h4><p>现代框架的源代码（.jsx, .vue, .ts 等）浏览器无法直接运行。构建就是把这些源代码转换成浏览器能理解的 HTML/CSS/JS 文件。</p><h4>React / Vue / Vite 项目</h4><p>这是最常见的前端项目类型。构建步骤如下：</p><ol><li><strong>打开终端，进入项目目录</strong><pre><code>cd /path/to/your/project</code></pre></li><li><strong>执行构建命令</strong><pre><code>npm run build</code></pre><p>构建完成后，项目目录里会多出一个 dist 文件夹（有些项目可能叫 build）。</p></li><li><strong>上传 dist 文件夹</strong><p>把 dist 文件夹（不是里面的文件）拖拽到上传区域即可。</p></li></ol><div class="callout"><strong>注意</strong><p>不要上传整个项目目录！只上传 dist 文件夹，其他文件（如 node_modules、src）不需要也不应该上传。</p></div><h4>Next.js 项目</h4><p>Next.js 默认是「服务端渲染」模式，需要额外配置才能导出静态文件。</p><ol><li><strong>修改配置文件</strong><p>打开项目根目录的 next.config.js（如果没有就新建一个），添加以下配置：</p><pre><code>/** @type {import(\'next\').NextConfig} */&#10;const nextConfig = {&#10;  output: \'export\',  // ← 添加这一行&#10;}&#10;&#10;module.exports = nextConfig</code></pre></li><li><strong>执行构建</strong><pre><code>npm run build</code></pre><p>构建完成后，静态文件会输出到 out 文件夹。</p></li><li><strong>上传 out 文件夹</strong><p>把 out 文件夹拖拽到上传区域即可。</p></li></ol><div class="callout"><strong>功能限制</strong><p>使用静态导出后，以下 Next.js 功能将不可用：</p><ul><li>API Routes（/api/*）</li><li>服务端渲染 (getServerSideProps)</li><li>增量静态再生 (ISR)</li><li>中间件 (Middleware)</li></ul></div><h4>纯 HTML 网页</h4><p>如果你的网页是手写的 HTML/CSS/JS，不需要任何构建步骤。直接把包含 index.html 的文件夹拖拽上传即可。</p>',
      'docs.faq1Q': '访问页面显示 404 或空白',
      'docs.faq1A': '请确认 <code>index.html</code> 位于 ZIP 根目录。如果页面依赖服务端接口或后端语言（如 PHP、Node.js），平台无法运行，需要先改成纯静态页面。',
      'docs.faq2Q': 'Slug 可以修改或重复使用吗',
      'docs.faq2A': '可以在应用卡片点「重命名」修改 Slug，访问地址会同步变更。删除应用后也可以用相同的 Slug 重新创建应用。',
      'docs.faq3Q': '上传提示文件类型不支持',
      'docs.faq3A': '平台只允许静态资源，例如 <code>.html</code> <code>.css</code> <code>.js</code> <code>.json</code>、图片、字体和音视频文件。请从 ZIP 中移除其他类型的文件。',
      'docs.faq4Q': '需要自己配置域名和 HTTPS 吗',
      'docs.faq4A': '不需要。平台会自动分配 <code>https://&lt;slug&gt;.&lt;平台域名&gt;</code> 的地址，并启用 HTTPS。',
      'docs.faq5Q': '可以通过程序自动发布吗',
      'docs.faq5A': '可以。控制台支持创建 API Key，通过 REST API 上传 ZIP 和回滚版本，适合接入 CI/CD 或脚本。',
      'docs.footer': 'DeployPages · 遇到问题？点击右下角「AI 助手」咨询。',

      'widget.assistant': 'AI 助手',
      'widget.assistantAria': '打开 AI 助手',
      'widget.assistantTitle': 'AI 助手'
    },

    en: {
      'common.docs': 'Docs',
      'common.cancel': 'Cancel',
      'common.create': 'Create',
      'common.copy': 'Copy',
      'common.copied': 'Copied',
      'common.logout': 'Sign out',
      'common.networkError': 'Network error. Please try again.',
      'common.email': 'Email',
      'common.password': 'Password',
      'common.switchToEn': 'Switch to English',
      'common.switchToZh': 'Switch to Chinese',
      'common.tagline': 'DeployPages handles build, deployment, and domain assignment — turning AI-generated code into accessible online apps in minutes.',

      'login.title': 'Sign in - DeployPages',
      'login.headline': 'AI apps live in minutes',
      'login.feature0': 'One-click publish AI-generated HTML and React/Vue/Vite build outputs',
      'login.feature1': 'Compatible with mainstream AI coding and app generation tools',
      'login.feature2': 'Skills / MCP inject deployment capabilities',
      'login.feature3': 'New projects automatically get a subdomain and HTTPS',
      'login.h1': 'Sign in',
      'login.passwordPlaceholder': 'Enter your password',
      'login.submit': 'Sign in',
      'login.localToggle': 'Sign in with local account',
      'login.noAccount': "Don't have an account?",
      'login.registerLink': 'Sign up',
      'login.errorDefault': 'Sign-in failed',
      'login.ssoDivider': 'or',
      'login.ssoButton': 'Continue with BBA-SSO',
      'login.ssoError': 'SSO sign-in failed, please try again',

      'register.title': 'Sign up - DeployPages',
      'register.h1': 'Sign up',
      'register.subtitle': 'Create your account and start publishing static sites',
      'register.passwordPlaceholder': 'Create a password',
      'register.passwordHint': 'At least 6 characters',
      'register.submit': 'Sign up',
      'register.hasAccount': 'Already have an account?',
      'register.loginLink': 'Sign in',
      'register.errorDefault': 'Sign-up failed',

      'console.title': 'Console - DeployPages',
      'console.adminLink': 'Admin console',
      'console.logout': 'Sign out',
      'console.myApps': 'My apps',
      'console.createApp': 'Create app',
      'console.emptyApps': 'No apps yet',
      'console.quota': 'Quota',
      'console.quotaApps': 'Apps',
      'console.quotaDisk': 'Disk',
      'console.emptyKeys': 'No API keys yet',
      'console.installSkill': 'AI Skill',
      'console.skillDesc': 'Paste this line into your AI agent to install the static-publish skill.',
      'console.createAppTitle': 'Create app',
      'console.createAppDesc': 'Enter app details to create a new site',
      'console.slugHint': 'Must start with a lowercase letter; lowercase letters, numbers, and hyphens only',
      'console.titleLabel': 'Title',
      'console.titlePlaceholder': 'My app',
      'console.publishTitle': 'Publish new version',
      'console.publishDesc': 'Upload a ZIP file to publish a new version',
      'console.zipLabel': 'Choose ZIP file',
      'console.zipHint': 'Max 50MB ZIP, 200MB extracted, up to 2,000 files',
      'console.uploadPublish': 'Upload and publish',
      'console.dropzoneTitle': 'Drag and drop files or ZIPs here',
      'console.dropzoneOr': 'or',
      'console.chooseFile': 'Choose files',
      'console.chooseFolder': 'Choose folder',
      'console.sampleTemplate': 'Sample template',
      'console.summaryMeta': '{count} files · {size}',
      'console.summarySkipped': '({count} hidden files skipped)',
      'console.packing': 'Packaging…',
      'console.packFailed': 'Failed to build ZIP, please retry',
      'console.errTooManyFiles': 'Too many files (max 2,000)',
      'console.errTooLarge': 'ZIP file exceeds the 50MB limit',
      'console.errPackedTooLarge': 'Packaged ZIP exceeds the 50MB limit',
      'console.errExtractedTooLarge': 'Total size exceeds the 200MB extracted limit',
      'console.errFileType': 'Unsupported file type: {name}',
      'console.errFolderDrop': 'Folder drag-and-drop is not supported. Please use the "Choose folder" button.',
      'console.rollbackTitle': 'Confirm rollback',
      'console.rollbackPrefix': 'Roll back to version',
      'console.rollbackSuffix': '? The current version will be replaced.',
      'console.confirmRollback': 'Confirm rollback',
      'console.deleteTitle': 'Confirm deletion',
      'console.deletePrefix': 'Delete app',
      'console.deleteSuffix': '? This cannot be undone.',
      'console.delete': 'Delete',
      'console.rename': 'Rename',
      'console.renameTitle': 'Rename app',
      'console.renameDesc': 'Update the title or slug. Changing the slug also changes the site URL.',
      'console.confirmRename': 'Confirm rename',
      'console.renameFailed': 'Rename failed',
      'console.revokeTitle': 'Confirm revocation',
      'console.revokePrefix': 'Revoke API key',
      'console.revokeSuffix': '? Agents using this key will lose access.',
      'console.revoke': 'Revoke',
      'console.createKeyTitle': 'Create API key',
      'console.createKeyDesc': 'Create an API key for an agent',
      'console.keyName': 'Name',
      'console.keyNameHint': 'Describe what this key is for',
      'console.publish': 'Publish',
      'console.versions': 'Versions',
      'console.siteUrl': 'URL',
      'console.emptyVersions': 'No versions yet',
      'console.versionLabel': 'Version',
      'console.current': 'Current',
      'console.rollback': 'Roll back',
      'console.createFailed': 'Creation failed',
      'console.selectFile': 'Please choose a file',
      'console.publishSuccess': 'Published successfully!',
      'console.siteUrlLabel': 'URL: ',
      'console.uploadFailed': 'Upload failed',
      'console.rollbackFailed': 'Rollback failed',
      'console.deleteFailed': 'Deletion failed',
      'console.logoutFailed': 'Sign-out failed. Please try again.',
      'console.revokeFailed': 'Revocation failed',

      'admin.title': 'Admin console - DeployPages',
      'admin.backToConsole': 'Back to console',
      'admin.pageTitle': 'Admin console',
      'admin.pageDesc': 'Overview of users, apps, and storage usage',
      'admin.statUsers': 'Total users',
      'admin.statApps': 'Total apps',
      'admin.statVersions': 'Total versions',
      'admin.statDisk': 'Disk usage',
      'admin.statNginx': 'Nginx conns',
      'admin.allUsers': 'All users',
      'admin.allApps': 'All apps',
      'admin.loading': 'Loading...',
      'admin.adminRequired': 'Administrator access required',
      'admin.emptyUsers': 'No users yet',
      'admin.emptyApps': 'No apps yet',
      'admin.thEmail': 'Email',
      'admin.thRole': 'Role',
      'admin.thApps': 'Apps',
      'admin.thDisk': 'Disk',
      'admin.thRegistered': 'Joined',
      'admin.thTitle': 'Title',
      'admin.thOwner': 'Owner',
      'admin.thVersions': 'Versions',
      'admin.thSize': 'Size',
      'admin.thStatus': 'Status',
      'admin.thCreated': 'Created',
      'admin.roleAdmin': 'Admin',
      'admin.roleUser': 'User',
      'admin.published': 'Published',
      'admin.unpublished': 'Unpublished',
      'admin.thActions': 'Actions',
      'admin.deleteApp': 'Delete',
      'admin.deleteAppConfirm': 'Delete app "{slug}"? All of its versions and site files will be permanently removed.',
      'admin.deleteAppFailed': 'Delete failed. Please try again.',
      'admin.deleteUser': 'Delete',
      'admin.deleteUserConfirm': 'Delete user "{email}"? All of their apps, versions, and site files will be permanently removed.',
      'admin.deleteUserFailed': 'Delete failed. Please try again.',
      'admin.deleteUserSelf': 'You cannot delete your own account',
      'admin.logoutFailed': 'Sign-out failed. Please try again.',

      'docs.title': 'Documentation - DeployPages',
      'docs.enterConsole': 'Open console',
      'docs.h1': 'Publish your first page in 3 minutes',
      'docs.lede': 'DeployPages lets you upload a ZIP archive or publish through an AI Agent Skill, and automatically assigns an accessible HTTPS URL.',
      'docs.prepTitle': 'Before you publish',
      'docs.prepDesc': 'Prepare a static site that opens directly, then package its files into a ZIP.',
      'docs.prepNote1': 'The ZIP root must contain <code>index.html</code>, which becomes the homepage. If the ZIP contains a single top-level folder, it will be unpacked automatically.',
      'docs.prepNote2': 'Limits: 50MB ZIP, 200MB extracted, up to 2,000 files. Only static files (HTML, CSS, JS, images, fonts, audio/video) are supported; server-side code such as PHP or Node.js is not.',
      'docs.methodsTitle': 'Two ways to publish',
      'docs.methodsDesc': 'Pick either method; both produce an HTTPS URL when finished.',
      'docs.method1Label': 'Option 1',
      'docs.method1Title': 'Upload a ZIP in the browser',
      'docs.method1Desc': 'Best for manual publishing, with no tools to install.',
      'docs.method1Step1': '<strong>Sign in to the console</strong>',
      'docs.method1Step2': '<strong>Create an app</strong>: enter a slug (site identifier starting with a lowercase letter) and a title',
      'docs.method1Step3': '<strong>Click "Publish"</strong>: choose a ZIP to upload from the app card',
      'docs.method1Step4': '<strong>Copy the URL</strong>: once uploaded, visit <code>https://&lt;slug&gt;.&lt;platform-domain&gt;</code>',
      'docs.method2Label': 'Option 2',
      'docs.method2Title': 'AI Agent Skill',
      'docs.method2Desc': 'Best for ongoing updates; let an AI agent build and upload.',
      'docs.method2Step1': '<strong>Install the Skill</strong>: copy the command from the "Install Skill" card and paste it into your AI agent',
      'docs.method2Step2': '<strong>Say one sentence</strong>: "Publish this project to DeployPages with the slug my-site."',
      'docs.method2Step3': '<strong>It just happens</strong>: the agent builds, packages, uploads, and returns the URL',
      'docs.method2Step4': '<strong>Update again</strong>: repeat step 2; each run creates a new version',
      'docs.versionsTitle': 'Versions and rollback',
      'docs.versionsDesc': 'Every publish creates a new version, and older versions are always kept.',
      'docs.versionStep1Title': 'View versions',
      'docs.versionStep1Desc': 'Click "Versions" on an app card to see all historical versions.',
      'docs.versionStep2Title': 'One-click rollback',
      'docs.versionStep2Desc': 'Choose a version and click "Roll back"; it takes effect immediately with no re-upload.',
      'docs.versionStep3Title': 'Keep publishing',
      'docs.versionStep3Desc': 'Rollback never deletes versions, so you can return to the latest one at any time.',
      'docs.faqTitle': 'FAQ',
      'docs.faqFrameworkQ': 'Building with a framework',
      'docs.faqFrameworkA': '<p>If you build your site with a modern frontend framework such as React, Vue, or Next.js, you must first "build" the project to produce static files that run directly, then upload them.</p><h4>What is a "build"?</h4><p>Browsers cannot run framework source code (.jsx, .vue, .ts, etc.) directly. Building converts that source into HTML/CSS/JS files the browser understands.</p><h4>React / Vue / Vite projects</h4><p>This is the most common frontend project type. Steps to build:</p><ol><li><strong>Open a terminal and enter the project directory</strong><pre><code>cd /path/to/your/project</code></pre></li><li><strong>Run the build command</strong><pre><code>npm run build</code></pre><p>When it finishes, a dist folder appears in the project (some projects call it build).</p></li><li><strong>Upload the dist folder</strong><p>Drag the dist folder itself (not just its contents) into the upload area.</p></li></ol><div class="callout"><strong>Note</strong><p>Do not upload the whole project directory! Upload only the dist folder; other files such as node_modules and src are neither needed nor allowed.</p></div><h4>Next.js projects</h4><p>Next.js uses server-side rendering by default, so extra configuration is required to export static files.</p><ol><li><strong>Update the config file</strong><p>Open next.config.js in the project root (create it if missing) and add the following:</p><pre><code>/** @type {import(\'next\').NextConfig} */&#10;const nextConfig = {&#10;  output: \'export\',  // ← add this line&#10;}&#10;&#10;module.exports = nextConfig</code></pre></li><li><strong>Run the build</strong><pre><code>npm run build</code></pre><p>Static files are output to the out folder.</p></li><li><strong>Upload the out folder</strong><p>Drag the out folder into the upload area.</p></li></ol><div class="callout"><strong>Limitations</strong><p>With static export, the following Next.js features are unavailable:</p><ul><li>API Routes (/api/*)</li><li>Server-side rendering (getServerSideProps)</li><li>Incremental Static Regeneration (ISR)</li><li>Middleware</li></ul></div><h4>Plain HTML pages</h4><p>If your page is hand-written HTML/CSS/JS, no build step is needed. Just drag the folder containing index.html into the upload area.</p>',
      'docs.faq1Q': 'The page shows 404 or is blank',
      'docs.faq1A': 'Make sure <code>index.html</code> is at the ZIP root. If the page depends on server APIs or backend languages such as PHP or Node.js, it cannot run here; convert it to a purely static page first.',
      'docs.faq2Q': 'Can a slug be changed or reused?',
      'docs.faq2A': 'Yes. Click "Rename" on the app card to change the slug, and the site URL updates accordingly. After an app is deleted, you can also create a new app with the same slug.',
      'docs.faq3Q': 'Upload says a file type is not supported',
      'docs.faq3A': 'Only static assets are allowed, such as <code>.html</code>, <code>.css</code>, <code>.js</code>, <code>.json</code>, images, fonts, and audio/video files. Remove other file types from the ZIP.',
      'docs.faq4Q': 'Do I need to configure a domain and HTTPS?',
      'docs.faq4A': 'No. The platform automatically assigns a <code>https://&lt;slug&gt;.&lt;platform-domain&gt;</code> URL with HTTPS enabled.',
      'docs.faq5Q': 'Can I publish programmatically?',
      'docs.faq5A': 'Yes. Create an API key in the console and use the REST API to upload ZIPs and roll back versions, suitable for CI/CD or scripts.',
      'docs.footer': 'DeployPages · Need help? Ask the "AI Assistant" in the bottom-right corner.',

      'widget.assistant': 'AI Assistant',
      'widget.assistantAria': 'Open AI Assistant',
      'widget.assistantTitle': 'AI Assistant'
    }
  };

  function readStoredLang() {
    try {
      return localStorage.getItem(STORAGE_KEY) === 'en' ? 'en' : 'zh';
    } catch (e) {
      return 'zh';
    }
  }

  let lang = readStoredLang();
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';

  function t(key) {
    const table = dict[lang] || dict.zh;
    return table[key] != null ? table[key] : (dict.zh[key] != null ? dict.zh[key] : key);
  }

  const LANG_SWITCH_ICON = '<svg class="lang-switch-icon" viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path fill="currentColor" d="M568.25 483.78125h-8.0625l30.9375 172.5c20.53125-7.40625 39.09375-18.1875 55.5-32.53125-16.78125-20.53125-30.65625-43.3125-41.15625-67.6875l32.625-4.21875c9 18.46875 19.3125 34.78125 30.9375 48.84375 24.09375-29.25 42.65625-68.25 55.59375-117l-156.375 0.09375z m123.1875 140.0625c18.5625 16.125 39.75 27.84375 63.5625 35.15625l14.90625 4.59375-8.71875 31.78125-14.90625-4.59375c-28.59375-8.71875-54.9375-23.71875-77.25-43.6875-20.90625 18.75-45.375 33.09375-72 42L617.9375 805.25H493.71875l-16.6875 75.9375h389.25c18.28125 0 33.09375-14.8125 33.09375-33.09375V285.125c0-18.28125-14.8125-33.09375-33.09375-33.09375H518.5625l25.875 144.28125-1.03125-0.375 3 15.84375 0.46875-2.0625 7.3125 41.0625h80.25v-33.09375h62.0625v33.09375h103.5V483.875h-43.125c-14.4375 58.125-36.1875 104.90625-65.4375 139.96875zM459.78125 805.0625H157.71875c-36.5625 0-66.1875-29.625-66.1875-66.1875V175.90625c0-36.5625 29.625-66.1875 66.1875-66.1875h331.125l20.8125 109.21875h356.53125c36.5625 0 66.1875 29.625 66.1875 66.1875v562.96875c0 36.5625-29.625 66.1875-66.1875 66.1875H435.78125l24-109.21875z m-156.46875-255v-34.78125h-65.4375v-51.28125h60.84375V429.5h-60.84375v-43.6875h65.4375v-34.5H199.8125v198.65625h103.5z m159.9375 0V450.96875c0-18-4.125-31.78125-12.375-41.4375-8.25-9.5625-20.4375-14.34375-36.375-14.34375-9.375 0-17.71875 1.875-25.03125 5.625-7.3125 3.75-13.3125 9.46875-17.25 16.6875h-2.0625l-5.0625-19.40625h-28.6875v151.96875h37.5v-71.53125c0-17.90625 2.34375-30.75 7.03125-38.53125 4.59375-7.78125 12.28125-11.625 22.78125-11.625 7.6875 0 13.3125 2.71875 16.78125 8.25 3.5625 5.53125 5.34375 13.6875 5.34375 24.65625v88.78125H463.25z"></path></svg>';

  function updateSwitches() {
    const ariaKey = lang === 'zh' ? 'common.switchToEn' : 'common.switchToZh';
    document.querySelectorAll('.lang-switch').forEach((btn) => {
      btn.innerHTML = LANG_SWITCH_ICON;
      btn.setAttribute('aria-label', dict[lang][ariaKey]);
      btn.title = btn.getAttribute('aria-label');
    });
  }

  function apply() {
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';

    document.querySelectorAll('[data-i18n]').forEach((el) => {
      el.textContent = t(el.getAttribute('data-i18n'));
    });
    // Dictionary values are static, trusted strings (used only for inline <code>/<strong>).
    document.querySelectorAll('[data-i18n-html]').forEach((el) => {
      el.innerHTML = t(el.getAttribute('data-i18n-html'));
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      el.setAttribute('placeholder', t(el.getAttribute('data-i18n-placeholder')));
    });
    document.querySelectorAll('[data-i18n-title]').forEach((el) => {
      el.setAttribute('title', t(el.getAttribute('data-i18n-title')));
    });
    document.querySelectorAll('[data-i18n-aria-label]').forEach((el) => {
      el.setAttribute('aria-label', t(el.getAttribute('data-i18n-aria-label')));
    });

    updateSwitches();
  }

  function setLang(next) {
    lang = next === 'en' ? 'en' : 'zh';
    try {
      localStorage.setItem(STORAGE_KEY, lang);
    } catch (e) {
      // Ignore storage failures; the language still applies for this page.
    }

    if (document.body && document.body.hasAttribute('data-i18n-reload')) {
      window.location.reload();
      return;
    }

    apply();
    window.dispatchEvent(new CustomEvent('i18n:changed', { detail: { lang: lang } }));
  }

  function init() {
    apply();
    document.querySelectorAll('.lang-switch').forEach((btn) => {
      btn.addEventListener('click', () => {
        setLang(lang === 'zh' ? 'en' : 'zh');
      });
    });
  }

  const style = document.createElement('style');
  style.textContent = `
    .lang-switch {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 0;
      border: none;
      background: none;
      color: #4d4d4d;
      line-height: 0;
      cursor: pointer;
      transition: color 0.15s ease;
    }
    .lang-switch-icon { width: 24px; height: 24px; display: block; }
    .login-lang-switch .lang-switch-icon { width: 28px; height: 28px; }
    .lang-switch:hover { color: #000000; }
    .lang-switch:focus-visible { outline: 2px solid #171717; outline-offset: 2px; }
    html[lang="zh-CN"] .eyebrow-en { display: none; }
  `;
  document.head.appendChild(style);

  window.t = t;
  window.i18n = {
    getLang: () => lang,
    locale: () => (lang === 'zh' ? 'zh-CN' : 'en-US'),
    setLang: setLang,
    t: t
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
