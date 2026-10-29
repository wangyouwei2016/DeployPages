# 部署指南

完整的部署和配置指南，帮助你在生产环境中运行静态发布平台。

## 目录

- [前置要求](#前置要求)
- [域名准备](#域名准备)
- [服务器配置](#服务器配置)
- [应用部署](#应用部署)
- [Nginx 配置](#nginx-配置)
- [SSL 证书](#ssl-证书)
- [首次使用](#首次使用)
- [运维指南](#运维指南)
- [故障排查](#故障排查)

---

## 前置要求

### 硬件要求

- **CPU**: 1 核及以上
- **内存**: 1GB 及以上（推荐 2GB）
- **磁盘**: 根据预期存储量，建议 20GB+
- **网络**: 公网 IP，80/443 端口开放

### 软件要求

- **操作系统**: Linux (Ubuntu 20.04+, CentOS 7+, Debian 10+)
- **Node.js**: >= 20.0.0
- **Nginx**: >= 1.18
- **Git**: 任意版本

### 域名要求

需要准备**两个域名**：

1. **管理域** (Console Domain)
   - 示例: `console.example.com`
   - 用途: 用户登录、应用管理
   - DNS: A 记录指向服务器 IP

2. **站点域** (Site Domain)
   - 示例: `apps.example.net`
   - 用途: 托管用户发布的静态网站
   - DNS: 泛域名记录 `*.apps.example.net` 指向服务器 IP

**重要**: 两个域名必须是**不同的可注册域名**（例如 `example.com` 和 `example.net`），以确保 Cookie 隔离。

---

## 域名准备

### 1. 购买域名

在域名注册商处购买两个域名：
- 管理域: `console.yourdomain.com`
- 站点域: `apps.yourdomain.net`（或其他 TLD）

### 2. 配置 DNS

#### 管理域 DNS 配置

```
类型: A
主机记录: console
记录值: <服务器公网 IP>
TTL: 600
```

#### 站点域 DNS 配置

```
类型: A
主机记录: *
记录值: <服务器公网 IP>
TTL: 600
```

### 3. 验证 DNS 解析

```bash
# 验证管理域
dig console.example.com +short
# 应返回服务器 IP

# 验证站点域泛解析
dig test.apps.example.net +short
# 应返回服务器 IP（任意子域名都应解析）
```

---

## 服务器配置

### 1. 系统更新

```bash
# Ubuntu/Debian
sudo apt update && sudo apt upgrade -y

# CentOS/RHEL
sudo yum update -y
```

### 2. 安装 Node.js

```bash
# 使用 NodeSource 仓库安装 Node.js 20
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs

# 验证安装
node --version  # 应显示 v20.x.x
npm --version
```

### 3. 安装 Nginx

```bash
# Ubuntu/Debian
sudo apt install -y nginx

# CentOS/RHEL
sudo yum install -y nginx

# 启动并设置开机自启
sudo systemctl start nginx
sudo systemctl enable nginx

# 验证运行状态
sudo systemctl status nginx
```

### 4. 安装 Git

```bash
# Ubuntu/Debian
sudo apt install -y git

# CentOS/RHEL
sudo yum install -y git

# 验证安装
git --version
```

### 5. 安装 PM2（进程管理）

```bash
sudo npm install -g pm2

# 验证安装
pm2 --version
```

---

## 应用部署

### 1. 克隆代码

```bash
cd /var/www
sudo git clone <your-repo-url> static-publish-platform
cd static-publish-platform
```

或者如果是本地部署：

```bash
cd /var/www
sudo cp -r /path/to/your/code static-publish-platform
cd static-publish-platform
```

### 2. 设置权限

```bash
# 创建应用用户（可选，推荐）
sudo useradd -r -s /bin/false static-publish

# 设置目录所有权
sudo chown -R $USER:$USER /var/www/static-publish-platform
sudo chmod -R 755 /var/www/static-publish-platform
```

### 3. 安装依赖

```bash
npm install
```

### 4. 配置环境变量

```bash
# 复制示例配置
cp .env.example .env

# 编辑配置文件
nano .env
```

#### 配置项说明

```bash
# 运行环境
NODE_ENV=production

# 服务端口（Nginx 会代理到此端口）
PORT=3000

# 数据库路径
DATABASE_PATH=./data/platform.db

# 站点文件存储根目录
SITES_ROOT=/var/www/sites

# 域名配置（必须与 DNS 配置一致）
CONSOLE_DOMAIN=console.example.com
SITE_DOMAIN=apps.example.net

# 会话密钥（必须修改为随机字符串）
SESSION_SECRET=your-very-secret-key-change-this

# 配额限制
MAX_APPS_PER_USER=10
MAX_DISK_BYTES=10737418240  # 10GB
```

#### 生成随机 SESSION_SECRET

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### 5. 创建站点目录

```bash
# 创建站点存储目录
sudo mkdir -p /var/www/sites

# 设置权限（根据运行用户调整）
sudo chown -R $USER:$USER /var/www/sites
sudo chmod -R 755 /var/www/sites
```

### 6. 构建应用

```bash
npm run build
```

### 7. 测试启动

```bash
# 测试启动
NODE_ENV=production npm start

# 应该看到：
# Server running on port 3000
# Environment: production
# Database: ./data/platform.db
# Sites root: /var/www/sites

# 按 Ctrl+C 停止
```

### 8. 使用 PM2 管理进程

```bash
# 启动应用
NODE_ENV=production pm2 start dist/index.js --name static-publish

# 查看状态
pm2 status

# 查看日志
pm2 logs static-publish

# 设置开机自启
pm2 startup
pm2 save
```

---

## Nginx 配置

### 1. 复制配置模板

```bash
sudo cp nginx/nginx.conf /etc/nginx/sites-available/static-publish
```

### 2. 编辑配置

```bash
sudo nano /etc/nginx/sites-available/static-publish
```

#### 需要修改的部分

**管理域配置**（搜索 `console.example.com`）：

```nginx
server_name console.example.com;  # 改为你的管理域

# SSL 证书路径（后续会配置）
ssl_certificate /etc/nginx/ssl/console.example.com.crt;
ssl_certificate_key /etc/nginx/ssl/console.example.com.key;
```

**站点域配置**（搜索 `*.apps.example.net`）：

```nginx
server_name *.apps.example.net;  # 改为你的站点域

# SSL 证书路径
ssl_certificate /etc/nginx/ssl/apps.example.net.crt;
ssl_certificate_key /etc/nginx/ssl/apps.example.net.key;

# 站点文件根目录
root /var/www/sites;  # 确保与 .env 中的 SITES_ROOT 一致
```

### 3. 启用站点

```bash
# 创建软链接
sudo ln -s /etc/nginx/sites-available/static-publish /etc/nginx/sites-enabled/

# 删除默认站点（可选）
sudo rm /etc/nginx/sites-enabled/default

# 测试配置
sudo nginx -t

# 重载 Nginx
sudo systemctl reload nginx
```

---

## SSL 证书

### 方案 A：自签名证书（测试环境）

#### 生成管理域证书

```bash
sudo mkdir -p /etc/nginx/ssl

sudo openssl req -x509 -nodes -days 365 -newkey rsa:2048 \
  -keyout /etc/nginx/ssl/console.example.com.key \
  -out /etc/nginx/ssl/console.example.com.crt \
  -subj "/CN=console.example.com"
```

#### 生成站点域泛域名证书

```bash
sudo openssl req -x509 -nodes -days 365 -newkey rsa:2048 \
  -keyout /etc/nginx/ssl/apps.example.net.key \
  -out /etc/nginx/ssl/apps.example.net.crt \
  -subj "/CN=*.apps.example.net"
```

### 方案 B：Let's Encrypt（生产环境推荐）

#### 安装 Certbot

```bash
# Ubuntu/Debian
sudo apt install -y certbot python3-certbot-nginx

# CentOS/RHEL
sudo yum install -y certbot python3-certbot-nginx
```

#### 获取管理域证书

```bash
sudo certbot --nginx -d console.example.com
```

#### 获取站点域泛域名证书

**注意**: 泛域名证书需要 DNS 验证

```bash
sudo certbot certonly --manual --preferred-challenges dns \
  -d "*.apps.example.net"
```

按提示添加 DNS TXT 记录完成验证。

#### 自动续期

```bash
# 测试续期
sudo certbot renew --dry-run

# Certbot 会自动添加定时任务
sudo systemctl status certbot.timer
```

### 设置证书权限

```bash
sudo chmod 600 /etc/nginx/ssl/*.key
sudo chmod 644 /etc/nginx/ssl/*.crt

# 重载 Nginx
sudo systemctl reload nginx
```

---

## 首次使用

### 1. 访问管理控制台

打开浏览器访问：`https://console.example.com`

**注意**: 如果使用自签名证书，浏览器会显示安全警告，需要手动接受。

### 2. 注册账户

1. 点击"注册"
2. 输入邮箱和密码（密码至少 6 位）
3. 点击"注册"按钮
4. 注册成功后自动登录

### 3. 创建第一个应用

1. 点击"创建应用"
2. 输入 Slug（例如 `my-first-site`）
   - 只能包含小写字母、数字、连字符
   - 必须以字母开头
   - 全局唯一，创建后不可修改
3. 输入标题（例如 "我的第一个网站"）
4. 点击"创建"

### 4. 发布网站

1. 准备一个包含静态网站的 zip 文件
   - 必须包含 `index.html`
   - 支持 HTML/CSS/JS/图片/字体等
   - 最大 50MB，解压后最大 200MB
2. 在应用卡片上点击"发布"
3. 选择 zip 文件
4. 点击"上传并发布"
5. 等待上传完成

### 5. 访问网站

发布成功后，访问：`https://my-first-site.apps.example.net`

你应该能看到上传的网站内容。

### 6. 发布新版本

1. 修改网站内容
2. 重新打包为 zip
3. 再次点击"发布"上传新版本
4. 访问网站查看更新

### 7. 回滚版本

1. 点击"版本"按钮查看历史版本
2. 找到要回滚的版本
3. 点击"回滚"按钮
4. 确认回滚
5. 访问网站验证

---

## 运维指南

### 日常监控

#### 查看应用状态

```bash
pm2 status
```

#### 查看日志

```bash
# 实时日志
pm2 logs static-publish

# 最近 100 行
pm2 logs static-publish --lines 100
```

#### 查看资源使用

```bash
pm2 monit
```

### 备份

#### 备份数据库

```bash
# 创建备份目录
mkdir -p /var/backups/static-publish

# 备份数据库
cp /var/www/static-publish-platform/data/platform.db \
   /var/backups/static-publish/platform.db.$(date +%Y%m%d)

# 建议设置定时任务
crontab -e
# 添加：0 2 * * * cp /var/www/static-publish-platform/data/platform.db /var/backups/static-publish/platform.db.$(date +\%Y\%m\%d)
```

#### 备份站点文件

```bash
# 备份站点文件
sudo tar -czf /var/backups/static-publish/sites.$(date +%Y%m%d).tar.gz \
  /var/www/sites

# 定时任务
# 0 3 * * * tar -czf /var/backups/static-publish/sites.$(date +\%Y\%m\%d).tar.gz /var/www/sites
```

### 更新应用

```bash
cd /var/www/static-publish-platform

# 拉取最新代码
git pull

# 安装新依赖
npm install

# 构建
npm run build

# 重启应用
pm2 restart static-publish
```

### 扩容

#### 增加磁盘空间

如果 `/var/www/sites` 空间不足：

```bash
# 挂载新磁盘
sudo mount /dev/vdb1 /mnt/data

# 迁移站点文件
sudo rsync -av /var/www/sites/ /mnt/data/sites/

# 更新配置
sudo nano /var/www/static-publish-platform/.env
# 修改 SITES_ROOT=/mnt/data/sites

# 更新 Nginx 配置
sudo nano /etc/nginx/sites-available/static-publish
# 修改 root /mnt/data/sites;

# 重启服务
pm2 restart static-publish
sudo systemctl reload nginx
```

---

## 故障排查

### 问题：无法访问管理控制台

**检查清单**:

1. DNS 解析是否正确
   ```bash
   dig console.example.com
   ```

2. Nginx 是否运行
   ```bash
   sudo systemctl status nginx
   ```

3. 应用是否运行
   ```bash
   pm2 status
   ```

4. 端口是否监听
   ```bash
   sudo netstat -tlnp | grep :3000
   sudo netstat -tlnp | grep :443
   ```

5. 防火墙是否放行
   ```bash
   sudo ufw status  # Ubuntu
   sudo firewall-cmd --list-all  # CentOS
   ```

6. 查看 Nginx 错误日志
   ```bash
   sudo tail -f /var/log/nginx/error.log
   ```

### 问题：无法访问发布的网站

**检查清单**:

1. 站点文件是否存在
   ```bash
   ls -la /var/www/sites/<slug>/current/
   ```

2. 软链接是否正确
   ```bash
   ls -la /var/www/sites/<slug>/current
   ```

3. Nginx 配置是否正确
   ```bash
   sudo nginx -t
   ```

4. 文件权限是否正确
   ```bash
   ls -la /var/www/sites/
   # 应该对 Nginx 用户可读
   ```

5. 查看 Nginx 访问日志
   ```bash
   sudo tail -f /var/log/nginx/access.log
   ```

### 问题：上传失败

**可能原因**:

1. **文件过大**
   - 检查 zip 文件大小（限制 50MB）
   - 检查解压后大小（限制 200MB）

2. **磁盘空间不足**
   ```bash
   df -h /var/www/sites
   ```

3. **文件类型不允许**
   - 检查 zip 中是否包含不允许的文件类型
   - 允许的类型：html, css, js, json, svg, png, jpg, gif, woff, woff2, ttf, ico, webp, avif, map

4. **路径穿越**
   - 检查 zip 中是否包含 `..` 或绝对路径

5. 查看应用日志
   ```bash
   pm2 logs static-publish --lines 50
   ```

### 问题：配额已满

**应用数量配额**:

```bash
# 查看用户应用数
sqlite3 data/platform.db "SELECT user_id, COUNT(*) FROM apps GROUP BY user_id;"
```

**磁盘配额**:

```bash
# 查看总使用量
du -sh /var/www/sites/

# 查看各应用使用量
du -sh /var/www/sites/*/
```

**调整配额**（如需要）:

```bash
nano /var/www/static-publish-platform/.env

# 修改
MAX_APPS_PER_USER=20
MAX_DISK_BYTES=21474836480  # 20GB

# 重启应用
pm2 restart static-publish
```

### 问题：SSL 证书错误

**检查清单**:

1. 证书文件是否存在
   ```bash
   ls -la /etc/nginx/ssl/
   ```

2. 证书是否过期
   ```bash
   sudo openssl x509 -in /etc/nginx/ssl/console.example.com.crt -noout -dates
   ```

3. 证书和密钥是否匹配
   ```bash
   sudo openssl x509 -noout -modulus -in /etc/nginx/ssl/console.example.com.crt | openssl md5
   sudo openssl rsa -noout -modulus -in /etc/nginx/ssl/console.example.com.key | openssl md5
   # 两个 MD5 值应该相同
   ```

4. 续期证书
   ```bash
   sudo certbot renew
   sudo systemctl reload nginx
   ```

---

## 安全建议

1. **定期更新系统**
   ```bash
   sudo apt update && sudo apt upgrade -y
   ```

2. **配置防火墙**
   ```bash
   sudo ufw allow 22/tcp   # SSH
   sudo ufw allow 80/tcp   # HTTP
   sudo ufw allow 443/tcp  # HTTPS
   sudo ufw enable
   ```

3. **使用 HTTPS**
   - 生产环境必须使用 HTTPS
   - 推荐使用 Let's Encrypt 免费证书

4. **定期备份**
   - 数据库每日备份
   - 站点文件每周备份
   - 备份文件保留至少 30 天

5. **监控日志**
   - 定期检查错误日志
   - 监控异常访问
   - 设置告警机制

6. **限制访问**
   - 管理域可考虑限制 IP 访问
   - 使用强密码
   - 定期更换 SESSION_SECRET

---

## 性能优化

### Nginx 优化

编辑 `/etc/nginx/nginx.conf`：

```nginx
worker_processes auto;
worker_connections 1024;

http {
    sendfile on;
    tcp_nopush on;
    tcp_nodelay on;
    keepalive_timeout 65;
    
    # Gzip 压缩
    gzip on;
    gzip_types text/plain text/css application/json application/javascript text/xml application/xml;
}
```

### Node.js 优化

使用 PM2 集群模式：

```bash
pm2 delete static-publish
NODE_ENV=production pm2 start dist/index.js -i max --name static-publish
```

### 数据库优化

定期清理旧版本（可选）：

```bash
# 保留每个应用最近 10 个版本
sqlite3 data/platform.db "
DELETE FROM versions WHERE id NOT IN (
  SELECT id FROM versions 
  WHERE app_id IN (SELECT id FROM apps)
  ORDER BY created_at DESC
  LIMIT 10
);"
```

---

## 联系支持

如有问题，请查看：

1. 应用日志: `pm2 logs static-publish`
2. Nginx 日志: `/var/log/nginx/error.log`
3. 系统日志: `journalctl -u nginx`

---

**最后更新**: 2026-10-28
