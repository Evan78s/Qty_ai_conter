<template>
  <div class="page-wrap">
    <div class="page-head">
      <div><h2>系统设置</h2><p class="sub">飞书授权、门店表格绑定、品牌与数据库</p></div>
    </div>

    <el-tabs v-model="tab" class="settings-tabs">
      <!-- 飞书授权 -->
      <el-tab-pane label="飞书授权" name="feishu">
        <div class="panel">
          <div class="panel-head">
            <div><h3>统一飞书凭证</h3><p class="hint">一把钥匙管所有表格。授权后全系统写入飞书都用它，各店再绑定各自的表格。</p></div>
            <el-button type="primary" size="small" @click="openCred()">+ 添加凭证</el-button>
          </div>
          <el-table :data="credentials" size="small" v-loading="loading">
            <el-table-column prop="appId" label="App ID" />
            <el-table-column prop="credentialsMasked" label="App Secret" />
            <el-table-column prop="scope" label="范围"><template #default="{ row }">{{ row.scope === 'platform' ? '公司默认' : '门店专用' }}</template></el-table-column>
            <el-table-column prop="status" label="状态"><template #default="{ row }"><el-tag size="small" :type="row.status === 'active' ? 'success' : 'info'">{{ row.status === 'active' ? '启用' : '停用' }}</el-tag></template></el-table-column>
            <el-table-column label="操作" width="140">
              <template #default="{ row }">
                <el-button link type="primary" size="small" @click="openCred(row)">编辑</el-button>
                <el-button link type="danger" size="small" @click="delCred(row)">删除</el-button>
              </template>
            </el-table-column>
          </el-table>
          <div class="help-box">
            <b>如何授权</b>
            <ol>
              <li>到飞书开放平台创建企业自建应用，拿到 App ID 和 App Secret</li>
              <li>开通「多维表格」相关权限（bitable:app）</li>
              <li>在这里填入凭证，并把应用添加为各店多维表格的协作者</li>
            </ol>
          </div>
        </div>
      </el-tab-pane>

      <!-- 门店绑定 -->
      <el-tab-pane label="门店表格绑定" name="binding">
        <div class="panel">
          <div class="panel-head">
            <div><h3>一店一表</h3><p class="hint">每个分店绑定一个飞书多维表格，该店所有业务数据存在这个表格的不同子表里。</p></div>
            <el-button type="primary" size="small" @click="openBinding()">+ 绑定门店</el-button>
          </div>
          <el-table :data="bindings" size="small" v-loading="loading">
            <el-table-column prop="storeName" label="门店" width="140" />
            <el-table-column prop="appToken" label="app_token" />
            <el-table-column label="子表" ><template #default="{ row }"><span class="tag-list"><el-tag v-for="(v,k) in row.tableIds" :key="k" size="small" type="info">{{ k }}</el-tag></span></template></el-table-column>
            <el-table-column prop="ownerName" label="授权人" width="100" />
            <el-table-column prop="status" label="状态" width="90"><template #default="{ row }"><el-tag size="small" :type="row.status === 'active' ? 'success' : 'warning'">{{ row.status === 'active' ? '正常' : '已断开' }}</el-tag></template></el-table-column>
            <el-table-column label="操作" width="140">
              <template #default="{ row }">
                <el-button link type="primary" size="small" @click="openBinding(row)">编辑</el-button>
                <el-button link size="small" @click="openBase(row)">打开表格</el-button>
                <el-button link type="danger" size="small" @click="delBinding(row)">解绑</el-button>
              </template>
            </el-table-column>
          </el-table>
        </div>
      </el-tab-pane>

      <!-- AI 统一知识库 -->
      <el-tab-pane label="AI 知识库" name="aikb">
        <div class="panel narrow">
          <h3>AI 助手 / 自媒体 AI · 统一知识库</h3>
          <p class="hint">给「AI 助手」和「自媒体 AI」下的所有 Agent（对话、素材生成工坊、互动回复建议、各 Skill）配同一份知识库。绑定的是门店飞书多维表格里的子表，<b>可多选</b>；系统<b>按用户本轮提示检索调用</b>，只把命中的条目交给模型参考，不整表塞进对话。知识内容仍留在飞书，不存进数据库。</p>
          <el-form label-position="top" class="brand-form">
            <el-form-item label="知识库所属门店">
              <el-select v-model="kbForm.storeId" style="width:100%" clearable placeholder="选择已绑定飞书表格的门店" @change="onKbStoreChange">
                <el-option v-for="s in storeList" :key="s.id" :label="s.name" :value="s.id" />
              </el-select>
            </el-form-item>
            <el-form-item label="飞书子表（可多选）">
              <div class="subtable-box">
                <div class="subtable-head">
                  <span class="mini-note">下拉里的子表来自上方门店绑定的多维表格。先点「拉取子表」，再勾选要作为知识库的表（最多 10 张）；例如 FAQ 知识库、项目价目表、门店档案、话术表等。换门店会清空已选并重新拉取。</span>
                  <el-button size="small" text type="primary" :loading="kbTablesLoading" @click="loadKbTables(true)">拉取子表</el-button>
                </div>
                <el-select v-model="kbForm.tableIds" multiple style="width:100%" clearable filterable
                  :loading="kbTablesLoading" @focus="loadKbTables()" placeholder="选择子表（可多选）">
                  <el-option v-for="t in kbTables" :key="t.tableId" :label="`${t.name}（${t.tableId}）`" :value="t.tableId" />
                </el-select>
                <div v-if="kbTablesError" class="mini-note" style="color:#B4472E;margin-top:6px">{{ kbTablesError }}</div>
                <div v-if="!kbTables.length && !kbTablesLoading && !kbTablesError" class="mini-note" style="margin-top:6px">暂无子表：请先选门店并点「拉取子表」。若提示未绑定，先到「门店表格绑定」完成该店的 app_token 绑定。</div>
              </div>
            </el-form-item>
          </el-form>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <el-button type="primary" size="small" :loading="kbSaving" @click="saveAiKb">保存绑定</el-button>
            <el-tag v-if="kbConfigured" type="success" size="small">已绑定 {{ kbForm.tableIds.length }} 张子表{{ kbStoreName ? ' · ' + kbStoreName : '' }}</el-tag>
            <el-tag v-else type="warning" size="small">未配置（不注入知识库）</el-tag>
            <span v-if="kbError" class="mini-note" style="color:#B4472E;margin:0">{{ kbError }}</span>
          </div>
          <div class="help-box">
            <b>怎么生效</b>
            <ol>
              <li>选门店 → 拉取子表 → 多选要作为知识库的子表 → 保存绑定（本页仅公司总管理员可进入）。</li>
              <li>之后 AI 助手、自媒体 AI 工作台里的 AI 助手 / 素材生成 / 评论回复建议，都会<b>用用户本轮提问去检索知识库</b>，只把命中的条目作为回答依据；气泡显示「知识库命中 N 条」，资料里没有的内容模型不会编造。两个 AI 助手输入区都有「知识库 / 不查库」开关，用户可临时关掉本次调用。</li>
              <li>为控制响应速度，候选最多取 10 张子表、每表 40 行、总约 8000 字（5 分钟内存缓存），单轮只注入最相关的 24 行 / 4000 字；飞书暂时不可用时自动跳过知识库，不影响正常对话。</li>
              <li>清空子表并保存 = 关闭统一知识库。门店解绑或更换后请回来重新选一次。</li>
            </ol>
          </div>

          <div style="border-top:1px solid var(--line2);margin:18px 0 14px"></div>
          <h3>AI 生图 / 生视频 · 无水印与对话预览</h3>
          <p class="hint">所有 AI 助手（AI 助手页、自媒体 AI 助手弹窗、素材生成工坊）生成图片或视频后，系统会直接把链接渲染成对话框里的可预览卡片，并提供「无水印下载」按钮；生成结果缓存在服务器 30 天，不受上游临时链接 24 小时过期影响。</p>
          <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
            <el-switch v-model="mediaCfg.watermarkFree" active-text="要求上游无水印（watermark=false）" inactive-text="跟随上游默认" />
            <el-button type="primary" size="small" :loading="mediaSaving" @click="saveAiMedia">保存</el-button>
            <span v-if="mediaError" class="mini-note" style="color:#B4472E;margin:0">{{ mediaError }}</span>
          </div>
          <div class="help-box">
            <b>关于「无水印」</b>
            <ol>
              <li>开启后，系统会在 AI 助手 / 自媒体 AI 的每次请求里注入一条要求：调用生图/生视频工具时必须设 <code>watermark=false</code>，从源头不带「AI 生成」右下角标识，并要求用 <code>![名称](链接)</code> 格式回贴结果。仅公司总管理员可修改，保存后立即生效、全端一致。</li>
              <li>下载按钮保存的是上游返回的<b>原始文件字节</b>：系统不压缩、不叠加任何水印、不经第三方。若画面右下角仍出现「AI 生成」，说明上游 Agent 没按提示词关水印（部分上游在工具侧写死 <code>watermark=true</code>），此时需在上游 Agent 的生图工具参数里改掉，系统无法也不应抹除已有的 AI 生成标识。</li>
              <li>预览与下载链接是服务器签发的同源临时签名，过期或文件被清理（30 天）后按钮会提示重新生成；媒体缓存只落在服务器 <code>data/media/</code>，不写业务数据库。</li>
            </ol>
          </div>
        </div>
      </el-tab-pane>

      <!-- AI 客服接待：默认读取最新条数 -->
      <el-tab-pane label="客服读取条数" name="serviceview">
        <div class="panel narrow">
          <h3>AI 客服接待 · 默认读取最新条数</h3>
          <p class="hint">「待人工接待 / 知识库 FAQ / AI 回复记录 / 成交记录 / 飞书推送配置」五个页签，都按<b>最新新增在前</b>只读取这里设定的条数。选少一点，传输与渲染的数据少、加载更快；需要更多时点页内「查看更多」继续加载。全端统一生效，<b>仅公司总管理员可修改</b>。</p>
          <el-form label-position="top" class="brand-form">
            <el-form-item label="默认读取条数（三个可选项）">
              <el-radio-group v-model="serviceViewCfg.defaultLimit">
                <el-radio-button v-for="n in [20, 50, 100]" :key="n" :value="n">{{ n }} 条</el-radio-button>
              </el-radio-group>
              <div class="mini-note" style="margin-top:6px">推荐 20 条：表格秒开；选 50 / 100 条适合一次性看更多记录，但首次加载会稍慢。</div>
            </el-form-item>
            <el-button type="primary" size="small" :loading="serviceViewSaving" @click="saveServiceView">保存</el-button>
            <span v-if="serviceViewError" class="mini-note" style="color:#B4472E;margin-left:10px">{{ serviceViewError }}</span>
          </el-form>
          <div class="help-box">
            <b>怎么生效</b>
            <ol>
              <li>选一个条数并保存，只存一个数字在系统库里；业务数据仍留在飞书，不落 MySQL。</li>
              <li>之后四个数据页签与飞书推送配置的预览，都按这个条数读取<b>最新 N 条</b>；刷新页面或切页签即按新条数取数，不用重新部署。</li>
              <li>「查看更多」每次再按同一条数往后加载，直到全部加载完；飞书推送配置里的「卡片最多展示条数」是发到群里的卡片条数（1~10），与本设置互不冲突。</li>
              <li>为加快加载，服务端对同一张飞书表的读取做了 20 秒短缓存（保存编辑后立即失效）；飞书表在外部被改动时，最多延迟 20 秒可见。</li>
            </ol>
          </div>
        </div>
      </el-tab-pane>

      <!-- 品牌 -->
      <el-tab-pane label="平台品牌" name="brand">
        <div class="panel narrow">
          <h3>平台标识</h3>
          <p class="hint">修改后所有端刷新即生效。</p>
          <el-form label-position="top" class="brand-form">
            <el-form-item label="平台名称"><el-input v-model="brandForm.platformName" /></el-form-item>
            <el-form-item label="Logo 文字"><el-input v-model="brandForm.logoText" maxlength="4" /></el-form-item>
            <el-form-item label="Logo 图片地址（可选）">
              <el-input v-model="brandForm.logoUrl" placeholder="/logo.ico 或 https://..." />
              <img v-if="brandForm.logoUrl" :src="brandForm.logoUrl" alt="logo 预览" style="width:40px;height:40px;object-fit:contain;background:#fff;border:1px solid var(--line,#e5e7eb);border-radius:8px;margin-top:8px;padding:2px" />
            </el-form-item>
            <el-form-item label="副标题"><el-input v-model="brandForm.subtitle" /></el-form-item>
            <el-button type="primary" :loading="saving" @click="saveBrand">保存</el-button>
          </el-form>
        </div>
      </el-tab-pane>

      <!-- 找回密码通道 -->
      <el-tab-pane label="找回密码" name="recovery">
        <div class="panel">
          <h3>找回密码通道</h3>
          <p class="hint">配置后，员工在登录页点「忘记密码」，即可通过账号预留的邮箱或手机号收验证码自助重置密码。凭证加密存储，页面只显示掩码；不配置则登录页不显示对应选项。</p>

          <el-divider content-position="left">邮件（SMTP）</el-divider>
          <el-form label-position="top" class="brand-form">
            <div class="recover-grid">
              <el-form-item label="SMTP 主机"><el-input v-model="recoveryForm.mail.host" placeholder="smtp.exmail.qq.com" /></el-form-item>
              <el-form-item label="端口"><el-input-number v-model="recoveryForm.mail.port" :min="1" :max="65535" controls-position="right" /></el-form-item>
              <el-form-item label="发件邮箱"><el-input v-model="recoveryForm.mail.user" placeholder="noreply@yourdomain.com" /></el-form-item>
              <el-form-item label="授权码 / 密码">
                <el-input v-model="recoveryForm.mail.pass" type="password" show-password :placeholder="recoveryForm.mail.passMasked ? '已保存：' + recoveryForm.mail.passMasked + '，留空表示不修改' : '邮箱授权码（不是登录密码）'" />
              </el-form-item>
              <el-form-item label="发件人地址（可选）"><el-input v-model="recoveryForm.mail.from" placeholder="留空同发件邮箱" /></el-form-item>
              <el-form-item label="发件人名称（可选）"><el-input v-model="recoveryForm.mail.fromName" placeholder="默认用平台名称" /></el-form-item>
            </div>
            <el-form-item>
              <el-checkbox v-model="recoveryForm.mail.secure">使用 SSL/TLS（465 端口勾选，587 一般不勾）</el-checkbox>
            </el-form-item>
            <div class="recover-actions">
              <el-button :loading="mailTesting" @click="testRecoveryMail">测试连接</el-button>
              <el-button type="primary" :loading="saving" @click="saveRecovery">保存配置</el-button>
              <span v-if="recoveryForm.mail.configured" class="mini-note">邮件通道已配置</span>
            </div>
          </el-form>

          <el-divider content-position="left">手机短信（阿里云）</el-divider>
          <el-form label-position="top" class="brand-form">
            <div class="recover-grid">
              <el-form-item label="AccessKey ID"><el-input v-model="recoveryForm.sms.accessKeyId" placeholder="LTAI..." /></el-form-item>
              <el-form-item label="AccessKey Secret">
                <el-input v-model="recoveryForm.sms.accessKeySecret" type="password" show-password :placeholder="recoveryForm.sms.accessKeySecretMasked ? '已保存：' + recoveryForm.sms.accessKeySecretMasked + '，留空表示不修改' : 'AccessKey Secret'" />
              </el-form-item>
              <el-form-item label="短信签名"><el-input v-model="recoveryForm.sms.signName" placeholder="如：鹊太医" /></el-form-item>
              <el-form-item label="模板 CODE"><el-input v-model="recoveryForm.sms.templateCode" placeholder="SMS_xxxxxx" /></el-form-item>
              <el-form-item label="Region ID"><el-input v-model="recoveryForm.sms.regionId" placeholder="cn-hangzhou" /></el-form-item>
            </div>
            <p class="hint">短信模板内容需形如「验证码 ${code}，5 分钟内有效」，且变量必须是 code。使用前请先在阿里云控制台申请签名与模板并通过审核。</p>
            <el-button type="primary" :loading="saving" @click="saveRecovery">保存配置</el-button>
            <span v-if="recoveryForm.sms.configured" class="mini-note">短信通道已配置</span>
          </el-form>
        </div>
      </el-tab-pane>

      <!-- 数据库 -->
      <el-tab-pane label="数据库" name="database">
        <div class="panel">
          <h3>数据库连接状态</h3>
          <div v-if="dbInfo" class="db-grid">
            <div><span>状态</span><b :class="dbInfo.reachable ? 'ok' : 'bad'">{{ dbInfo.reachable ? '● 已连接' : '● 未连接' }}</b></div>
            <div><span>地址</span><b>{{ dbInfo.config?.host }}:{{ dbInfo.config?.port }}</b></div>
            <div><span>库名</span><b>{{ dbInfo.config?.name }}</b></div>
            <div><span>用户</span><b>{{ dbInfo.config?.user }}</b></div>
            <div><span>数据表</span><b>{{ dbInfo.tableCount }} 张（系统表 {{ dbInfo.systemTables }}）</b></div>
          </div>
          <div class="table-list"><el-tag v-for="t in dbInfo?.tables || []" :key="t" size="small" type="info">{{ t }}</el-tag></div>
          <div class="help-box">
            <b>说明</b>
            <p>数据库连接信息在系统安装时配置，存于服务器 <code>data/install.json</code>。如需更换数据库，请修改该文件后重启服务，或在安装向导首次配置时填入。</p>
          </div>
        </div>
      </el-tab-pane>

      <!-- Meta 投流 -->
      <el-tab-pane label="Meta 投流" name="meta">
        <div class="panel">
          <h3>Meta 广告数据对接</h3>
          <p class="hint">配一次长期 Token，境外推广看板即可自动拉取 Meta 广告数据；不配也可用 CSV 导入。</p>
          <el-form label-position="top" style="max-width:620px">
            <el-form-item label="Access Token（长期令牌）">
              <el-input v-model="metaForm.accessToken" type="password" show-password :placeholder="metaInfo?.accessTokenMasked ? ('已配置 ' + metaInfo.accessTokenMasked + '，留空保持') : 'EAAxxxx…'" />
            </el-form-item>
            <div class="grid g2">
              <el-form-item label="广告账户 ID（URL 里 act= 后的数字）"><el-input v-model="metaForm.accountId" placeholder="2041926046723925" /></el-form-item>
              <el-form-item label="商务管理 ID（URL 里 business_id=）"><el-input v-model="metaForm.businessId" placeholder="944158525162622" /></el-form-item>
            </div>
            <div class="grid g2">
              <el-form-item label="外币→人民币汇率">
                <el-input-number v-model="metaForm.exchangeRate" :min="0.01" :step="0.01" :precision="4" style="width:100%" />
                <div style="font-size:12px;color:#8a9487;line-height:1.6;margin-top:4px">系统自动读取广告账户结算币种：<b style="color:#d97706">人民币(CNY)账户按 1:1 直接统计，不换算，此项随便填都不影响</b>；只有美元等外币账户才用它换算成人民币。</div>
              </el-form-item>
              <el-form-item label="回退成效事件（可选）"><el-input v-model="metaForm.conversionAction" placeholder="仅 Meta 未返回成效时使用，如 purchase / lead / …" /></el-form-item>
            </div>
            <div class="grid g2">
              <el-form-item label="客单价（¥）">
                <el-input-number v-model="metaForm.aov" :min="1" :step="10" :precision="2" style="width:100%" />
                <div style="font-size:12px;color:#8a9487;line-height:1.6;margin-top:4px">真实客单价（如 400）。<b style="color:#d97706">看板有真实成交数据时，ROAS 直接用成交额算；没有成交数据时才用「转化 × 客单价」估算</b>。建议在「AI 客服接待 → 成交记录」录入真实成交。</div>
              </el-form-item>
            </div>
          </el-form>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <el-button type="primary" :loading="metaSaving" @click="saveMeta">保存配置</el-button>
            <el-button :loading="metaTesting" :disabled="!metaInfo?.configured" @click="testMeta">测试连接</el-button>
            <el-tag v-if="metaInfo?.configured" type="success" size="small">已配置</el-tag>
            <el-tag v-else type="warning" size="small">未配置</el-tag>
          </div>
          <div v-if="metaTestResult" class="help-box">连接正常：{{ metaTestResult.name }} · 币种 {{ metaTestResult.currency }}（{{ metaTestResult.currency === 'CNY' ? '人民币结算，花费按 1:1 直接统计，无需换算' : '外币结算，花费按上方汇率换算成人民币' }}） · 状态 {{ metaTestResult.accountStatus }}</div>
          <div class="help-box">
            <b>怎么拿到这三项</b>
            <ol>
              <li>打开 <code>business.facebook.com</code> → 商务设置 → 应用，创建或选一个应用。</li>
              <li>在系统用户里生成令牌，权限勾选 <code>ads_read</code>，复制长期 Access Token。</li>
              <li>把广告账户（ID 见上方 URL 的 <code>act=</code>）授权给该系统用户，权限 <code>查看/读取</code>。</li>
              <li>回到本页填入 Token、广告账户 ID、商务 ID，点保存，再点测试连接。</li>
            </ol>
            <p>Token 加密存在服务器，不会下发到浏览器；汇率只在账户为外币结算时用于换算成人民币，人民币账户自动按 1:1 统计。</p>
          </div>
        </div>
      </el-tab-pane>

      <!-- Google Ads 投流 -->
      <el-tab-pane label="Google Ads 投流" name="google">
        <div class="panel">
          <h3>Google Ads 广告数据对接</h3>
          <p class="hint">配一次 OAuth 刷新令牌 + 开发者令牌，境外推广看板即可自动拉取 Google Ads 数据；令牌还没批下来时可先用看板里的「导入 CSV」。</p>
          <el-form label-position="top" style="max-width:620px">
            <el-form-item label="开发者令牌（Developer Token）">
              <el-input v-model="googleForm.developerToken" type="password" show-password :placeholder="googleInfo?.developerTokenMasked ? ('已配置 ' + googleInfo.developerTokenMasked + '，留空保持') : 'Google Ads 后台 → 管理 → API 中心'" />
            </el-form-item>
            <div class="grid g2">
              <el-form-item label="OAuth Client ID"><el-input v-model="googleForm.clientId" placeholder="xxx.apps.googleusercontent.com" /></el-form-item>
              <el-form-item label="OAuth Client Secret"><el-input v-model="googleForm.clientSecret" type="password" show-password :placeholder="googleInfo?.clientSecretMasked ? ('已配置 ' + googleInfo.clientSecretMasked + '，留空保持') : 'Google Cloud 桌面应用客户端密钥'" /></el-form-item>
            </div>
            <el-form-item label="Refresh Token（刷新令牌，只显示一次，务必保存）">
              <el-input v-model="googleForm.refreshToken" type="password" show-password :placeholder="googleInfo?.refreshTokenMasked ? ('已配置 ' + googleInfo.refreshTokenMasked + '，留空保持') : '1//0gxxxx…'" />
            </el-form-item>
            <div class="grid g2">
              <el-form-item label="客户 ID（10 位数字，去横杠）"><el-input v-model="googleForm.customerId" placeholder="1234567890" /></el-form-item>
              <el-form-item label="登录客户 ID / MCC（可选）"><el-input v-model="googleForm.loginCustomerId" placeholder="用经理账号访问子账号时填" /></el-form-item>
            </div>
            <el-form-item label="外币→人民币汇率">
              <el-input-number v-model="googleForm.exchangeRate" :min="0.01" :step="0.01" :precision="4" style="width:100%" />
              <div style="font-size:12px;color:#8a9487;line-height:1.6;margin-top:4px">系统自动读取广告账户结算币种：<b style="color:#d97706">人民币(CNY)账户按 1:1 直接统计，不换算</b>；只有美元等外币账户才用它换算成人民币。Google Ads 的花费是 <code>cost_micros</code>，系统会自动除以 1,000,000。</div>
            </el-form-item>
          </el-form>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <el-button type="primary" :loading="googleSaving" @click="saveGoogle">保存配置</el-button>
            <el-button :loading="googleTesting" :disabled="!googleInfo?.configured" @click="testGoogle">测试连接</el-button>
            <el-tag v-if="googleInfo?.configured" type="success" size="small">已配置</el-tag>
            <el-tag v-else type="warning" size="small">未配置</el-tag>
          </div>
          <div v-if="googleTestResult" class="help-box">连接正常：{{ googleTestResult.name || 'Google Ads 账户' }} · 客户 ID {{ googleTestResult.customerId }} · 币种 {{ googleTestResult.currency }}（{{ googleTestResult.currency === 'CNY' ? '人民币结算，花费按 1:1 直接统计' : '外币结算，花费按上方汇率换算成人民币' }}） · API {{ googleTestResult.apiVersion }}</div>
          <div class="help-box">
            <b>怎么拿到这五项（约 15 分钟，只需一次）</b>
            <ol>
              <li>登录 <b>Google Ads 经理账号（MCC）</b> →「管理 / 工具 → API 中心」，申请并复制<b>开发者令牌</b>。刚申请是「待批准」状态：可立刻用于<b>测试账号</b>，读正式广告账号需等 Google 审批（也可能需要补「最低功能要求」）。</li>
              <li>到 <code>console.cloud.google.com</code> 建项目 →「API 和服务 → OAuth 同意屏幕」，应用类型选外部、状态「测试」时把自己的 Google 邮箱加进<b>测试用户</b>。</li>
              <li>「凭据 → 创建凭据 → OAuth 客户端 ID」→ 应用类型选<b>桌面应用</b>，复制 <b>Client ID / Client Secret</b>。</li>
              <li>打开 <code>developers.google.com/oauthplayground</code> → 右上齿轮勾选「Use your own OAuth credentials」填入上一步的 ID/Secret → 左侧「Input your own scopes」填 <code>https://www.googleapis.com/auth/adwords</code> → 授权 API（用有 Google Ads 权限的账号登录）→ 第 2 步点「Exchange authorization code for tokens」，复制 <b>Refresh token</b>。</li>
              <li>客户 ID 是 Google Ads 右上角那串 <code>123-456-7890</code> 去掉横杠；若上面用 MCC 授权、要读的是其下子账号，登录客户 ID 填 MCC 的 ID。</li>
            </ol>
            <p>五项凭证加密存在服务器，只回传掩码；系统每次同步自动用 Refresh Token 换临时 Access Token，不用手动续期。开发者令牌未获批期间，可在境外推广看板用「导入 CSV」把 Google Ads 后台导出的报表贴进来，数据口径完全一致。</p>
          </div>
        </div>
      </el-tab-pane>

      <!-- 系统升级 -->
      <el-tab-pane label="系统升级" name="upgrade">
        <div class="panel narrow">
          <h3>在线升级</h3>
          <p class="hint">从 GitHub 拉取最新版本并自动重建、重启，数据不会丢失。升级期间服务会短暂中断约 1 分钟，请在空闲时操作。</p>

          <div v-if="!upgradeInfo?.upgradeAvailable" class="help-box" style="border-color:#e6a23c">
            <b>当前部署方式不支持在线升级</b>
            <p>在线升级需要在首次部署时安装升级组件。请在服务器执行升级命令（见文档），或重新运行部署脚本安装升级组件后即可在此一键升级。</p>
          </div>

          <template v-else>
            <div class="upgrade-grid">
              <div><span>当前版本</span><b>{{ upgradeInfo?.version || '—' }}</b></div>
              <div><span>最新版本</span><b :class="upgradeInfo?.hasUpdate ? 'warn' : ''" :title="upgradeInfo?.remoteCommit || ''">{{ upgradeInfo?.remoteVersion || (upgradeInfo?.checkError ? '检测失败' : '检测中…') }}</b></div>
              <div><span>本地提交</span><b>{{ upgradeInfo?.commit || '—' }}</b></div>
              <div><span>组件状态</span><b :class="upgradeInfo?.hasUpdate ? 'warn' : (upgradeInfo?.hasUpdate === false ? 'ok' : '')">{{ upgradeInfo?.hasUpdate ? '● 有新版本' : (upgradeInfo?.hasUpdate === false ? '● 已是最新' : '● 无法确认') }}</b></div>
            </div>

            <div v-if="upgradeInfo?.checkError" class="help-box" style="border-color:#e6a23c">
              <b>版本检测未成功</b>
              <p>{{ upgradeInfo.checkError }}。点「检查更新」重试；「重新拉取并升级」不受影响，可直接点右侧按钮升级，升级后版本号以左下角显示为准。</p>
            </div>

            <div v-if="upgradeInfo && upgradeInfo.state !== 'idle'" class="upgrade-progress" :class="upgradeInfo.state">
              <p><b>{{ upgradeInfo.state === 'running' ? '升级进行中' : (upgradeInfo.state === 'success' ? '升级完成' : '升级失败') }}</b> · {{ upgradeInfo.stage }} · {{ upgradeInfo.message }}</p>
              <el-progress v-if="upgradeInfo.state === 'running'" :percentage="upgradeStagePercent(upgradeInfo.stage)" :stroke-width="8" />
            </div>

            <div style="display:flex;gap:8px;margin:16px 0;flex-wrap:wrap">
              <el-button size="small" :loading="checking" @click="checkUpdate">检查更新</el-button>
              <el-button size="small" :loading="upgrading" @click="refreshUpgrade(false, true)">刷新状态</el-button>
              <el-button size="small" @click="openUpgradeLog">查看日志</el-button>
              <el-button v-if="app.isSuper" type="primary" size="small" :disabled="upgradeInfo?.state === 'running'" :loading="upgrading" @click="doUpgrade">
                {{ upgradeInfo?.hasUpdate ? '一键升级到最新版' : '重新拉取并升级' }}
              </el-button>
            </div>

            <div v-if="upgradeInfo?.state === 'success'" class="help-box" style="border-color:#67c23a">
              <b>升级成功</b>
              <p>请按 Ctrl+F5 强制刷新浏览器以加载新版前端。若页面异常，请先清浏览器缓存。</p>
            </div>
            <div v-if="upgradeInfo?.state === 'error'" class="help-box" style="border-color:#f56c6c">
              <b>升级未完成</b>
              <p>{{ upgradeInfo.message }}。点「查看日志」了解详情，或按文档用命令行升级。</p>
            </div>
          </template>
        </div>
      </el-tab-pane>
    </el-tabs>

    <!-- 飞书凭证弹窗 -->
    <el-dialog v-model="credDialog" :title="credForm.id ? '编辑飞书凭证' : '添加飞书凭证'" width="480px">
      <el-form label-position="top">
        <el-form-item label="App ID"><el-input v-model="credForm.appId" placeholder="cli_xxx" /></el-form-item>
        <el-form-item label="App Secret"><el-input v-model="credForm.appSecret" type="password" show-password placeholder="不填则保持原值" /></el-form-item>
        <el-form-item label="范围"><el-select v-model="credForm.scope" style="width:100%"><el-option label="公司默认" value="platform" /><el-option label="门店专用" value="tenant" /></el-select></el-form-item>
      </el-form>
      <template #footer><el-button @click="credDialog = false">取消</el-button><el-button type="primary" :loading="saving" @click="saveCred">保存</el-button></template>
    </el-dialog>

    <!-- 门店绑定弹窗 -->
    <el-dialog v-model="bindDialog" :title="bindForm.id ? '编辑门店绑定' : '绑定门店表格'" width="560px">
      <el-form label-position="top">
        <el-form-item label="门店"><el-select v-model="bindForm.storeId" style="width:100%" :disabled="!!bindForm.id" @change="onStoreChange"><el-option v-for="s in storeList" :key="s.id" :label="s.name" :value="s.id" /></el-select></el-form-item>
        <el-form-item label="多维表格 app_token"><el-input v-model="bindForm.appToken" placeholder="bascnxxx" /></el-form-item>
        <el-form-item label="表格链接（可选，便于跳转）"><el-input v-model="bindForm.baseUrl" placeholder="https://xxx.feishu.cn/base/..." /></el-form-item>
        <el-form-item label="使用凭证"><el-select v-model="bindForm.credentialId" style="width:100%" clearable placeholder="公司默认"><el-option v-for="c in credentials" :key="c.id" :label="c.appId" :value="c.id" /></el-select></el-form-item>
        <el-form-item label="业务模块子表（全部子表均从下拉菜单选取，可随时更换）">
          <div class="subtable-box">
            <div class="subtable-head">
              <span class="mini-note">点「拉取子表」从该门店多维表格读取子表，再逐项下拉选择；新建绑定可先填 app_token 保存后再回来拉取。留空则按名称自动匹配。</span>
              <el-button size="small" text type="primary" :loading="loadingLedger" @click="loadLedgerTables(true)">拉取子表</el-button>
            </div>
            <div v-for="m in subModules" :key="m.key" class="subtable-row">
              <div class="subtable-label"><b>{{ m.label }}</b><span>{{ m.desc }}</span></div>
              <el-select v-model="bindForm.tableIds[m.key]" style="width:100%" clearable filterable allow-create default-first-option
                :loading="loadingLedger" @focus="loadLedgerTables()" :placeholder="m.placeholder">
                <el-option v-for="t in ledgerTables" :key="t.tableId" :label="`${t.name}（${t.tableId}）`" :value="t.tableId" />
              </el-select>
            </div>
            <div class="subtable-row" style="border-top:1px dashed var(--line2);padding-top:10px;margin-top:6px">
              <div class="subtable-label"><b>对账写入目标表（兼容兜底，可多选）</b><span>仅在 Skill 没输出「写入计划」时，把扁平字段按真实列名写入这些表；不选则默认写「每日对账录入」单表</span></div>
              <el-select v-model="bindForm.tableIds.reconcileTargets" multiple style="width:100%" clearable filterable allow-create default-first-option
                :loading="loadingLedger" @focus="loadLedgerTables()" placeholder="选择兼容兜底的目标表（可多选）">
                <el-option v-for="t in ledgerTables" :key="t.tableId"
                  :label="`${t.name}（${t.tableId}）${isSummaryTable(t) ? ' · 周月汇总表' : ''}`" :value="t.tableId" />
              </el-select>
              <div class="mini-note" style="color:#B4472E;margin-top:4px"><b>v2.8.70 起写入范围由对账 Skill 的「写入计划」决定</b>：Skill 要写几张表就写几张，字段严格按该表真实列名，系统不做表名映射、别名、固定列或张数限制；这里勾选的表只作无写入计划时的兜底（上限 20 张）。「门店周月汇总」的周/月聚合行仍由系统按日表自动重算生成。</div>
            </div>
            <div class="subtable-row" style="border-top:1px dashed var(--line2);padding-top:10px;margin-top:6px">
              <div class="subtable-label"><b>工单图写入表（兼容兜底）</b><span>仅在 Skill 没输出写入计划时生效：手抄工单图写这一张表的「原始工单图」附件列；留空默认「门店每日台账」</span></div>
              <el-select v-model="bindForm.tableIds.imageAttachTable" style="width:100%" clearable filterable
                :loading="loadingLedger" @focus="loadLedgerTables()" placeholder="留空 = 门店每日台账（推荐）">
                <el-option v-for="t in ledgerTables" :key="t.tableId" :label="`${t.name}（${t.tableId}）`" :value="t.tableId" />
              </el-select>
              <div class="mini-note">有写入计划时，工单图按计划里标注「工单图: true」的表写入（可用「附件列」指定列名），此处选择不生效；其它表不再检查附件列，也不会提示「该表没有附件列」。</div>
            </div>
          </div>
        </el-form-item>
        <el-form-item label="项目价目表 · 列顺序（后台调整，全端生效）">
          <div class="price-order-box">
            <div class="mini-note">
              默认按飞书表格的字段顺序排列；「ID」字段固定排第一列（不可移动），「service-name」显示为「项目名称」。用 ↑ ↓ 调整其余列顺序，点「保存绑定」后所有手机 / 电脑端统一生效。
              <el-button size="small" text type="primary" :loading="priceColumnsLoading" @click="loadPriceColumns(true)">重新拉取字段</el-button>
              <el-button size="small" text @click="resetPriceOrder">恢复飞书默认顺序</el-button>
            </div>
            <div v-if="priceColumnsError" class="mini-note" style="color:#B4472E">{{ priceColumnsError }}</div>
            <div v-if="priceOrder.length && !priceIdField" class="mini-note" style="color:#B4472E">未在飞书价目表中找到「ID」字段（兼容 id / 编号 / 项目ID / service-id），当前第一列为「{{ priceOrder[0] }}」，不会强制锁列。</div>
            <div v-for="(c,i) in priceOrder" :key="c" class="price-order-row">
              <span class="po-idx">{{ i + 1 }}</span>
              <div class="po-name"><b>{{ priceLabels[c] || c }}</b><span v-if="priceLabels[c] && priceLabels[c] !== c">{{ c }}</span></div>
              <el-button size="small" text :disabled="i <= 1" @click="movePrice(i,-1)">↑</el-button>
              <el-button size="small" text :disabled="i === 0 || i >= priceOrder.length - 1" @click="movePrice(i,1)">↓</el-button>
              <span v-if="i === 0" class="po-fixed">固定第一列 · {{ priceIdField || 'ID' }}</span>
            </div>
            <div v-if="!priceOrder.length" class="mini-note">暂无字段：新建绑定请先填 app_token 保存一次，再回来点「重新拉取字段」；已绑定门店请检查「门店档案 · 价目表」子表是否选对。</div>
          </div>
        </el-form-item>
        <el-form-item label="AI 客服接待 · 列顺序与可选列（管理员定，全端生效）">
          <div class="price-order-box">
            <div class="mini-note">
              管理员决定各表可勾选的列、默认显示哪些、哪些渲染成可点击链接、<b>哪些允许编辑</b>，并用 ↑ ↓ 排顺序；用户只能在页面上勾选显隐，不能改这张清单。「待人工接待」与「AI回复记录」是同一张飞书表的两个视图，列与可编辑字段分开配。切到别的表分别配置。
              接待状态、日期、金额、链接等列<b>由系统按飞书真实字段名自动识别</b>，不需手填。
              <el-button size="small" text type="primary" :loading="serviceFieldsLoading" @click="loadServiceFields(true)">拉取字段</el-button>
            </div>
            <div v-if="serviceFieldsError" class="mini-note" style="color:#B4472E">{{ serviceFieldsError }}</div>
            <el-radio-group v-model="serviceColView" size="small" style="margin:6px 0 10px">
              <el-radio-button v-for="v in serviceColViews" :key="v.key" :value="v.key">{{ v.label }}</el-radio-button>
            </el-radio-group>
            <div v-for="(c,i) in servicePanel[serviceColView]" :key="c" class="price-order-row">
              <span class="po-idx">{{ i + 1 }}</span>
              <div class="po-name"><b>{{ c }}</b></div>
              <el-checkbox v-model="serviceColFlags.optional[c]" size="small">可选</el-checkbox>
              <el-checkbox v-model="serviceColFlags.visible[c]" size="small" :disabled="!serviceColFlags.optional[c]">默认</el-checkbox>
              <el-checkbox v-model="serviceColFlags.link[c]" size="small" :disabled="!serviceColFlags.optional[c]">链接</el-checkbox>
              <el-checkbox v-model="serviceColFlags.edit[c]" size="small" :disabled="!serviceColFlags.optional[c]">可编辑</el-checkbox>
              <el-button size="small" text :disabled="i === 0" @click="moveServiceCol(i,-1)">↑</el-button>
              <el-button size="small" text :disabled="i >= servicePanel[serviceColView].length - 1" @click="moveServiceCol(i,1)">↓</el-button>
            </div>
            <div v-if="!servicePanel[serviceColView].length" class="mini-note">暂无字段：请先选好子表并保存绑定，再点上方「拉取字段」。</div>
          </div>
        </el-form-item>
      </el-form>
      <template #footer><el-button @click="bindDialog = false">取消</el-button><el-button type="primary" :loading="saving" @click="saveBinding">保存绑定</el-button></template>
    </el-dialog>

    <!-- 升级日志弹窗 -->
    <el-dialog v-model="logDialog" title="升级日志" width="720px">
      <pre class="upgrade-log">{{ upgradeLog }}</pre>
      <template #footer><el-button @click="logDialog = false">关闭</el-button><el-button size="small" @click="loadUpgradeLog">刷新</el-button></template>
    </el-dialog>
  </div>
</template>
<script setup lang="ts">
import { ref, reactive, computed, onMounted, onUnmounted, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api } from '../api';
import { useAppStore } from '../stores/app';
const app = useAppStore();

const tab = ref('feishu');
const loading = ref(false);
const saving = ref(false);
const credentials = ref<any[]>([]);
const bindings = ref<any[]>([]);
const storeList = ref<any[]>([]);
const brandForm = reactive<any>({ platformName: '', logoUrl: '', logoText: '', subtitle: '' });
const dbInfo = ref<any>(null);
const metaForm = reactive<any>({ accessToken: '', accountId: '', businessId: '', exchangeRate: 7.2, conversionAction: '', aov: 400 });
const metaInfo = ref<any>(null);
const metaSaving = ref(false); const metaTesting = ref(false); const metaTestResult = ref<any>(null);
const googleForm = reactive<any>({ developerToken: '', clientId: '', clientSecret: '', refreshToken: '', customerId: '', loginCustomerId: '', exchangeRate: 7.2 });
const googleInfo = ref<any>(null);
const googleSaving = ref(false); const googleTesting = ref(false); const googleTestResult = ref<any>(null);
const recoveryForm = reactive<any>({
  mail: { host: '', port: 587, user: '', pass: '', passMasked: '', from: '', fromName: '', secure: false, configured: false },
  sms: { accessKeyId: '', accessKeySecret: '', accessKeySecretMasked: '', signName: '', templateCode: '', regionId: 'cn-hangzhou', configured: false },
});
const mailTesting = ref(false);

// 全部业务子表统一用下拉选取（仍可手填 table_id 兜底：新建绑定尚未拉取子表时用）。
// key 与后端 tableIds 的键一一对应，改动这里不会影响已有绑定数据。
const subModules = [
  { key: 'performance', label: '门店周月汇总（周/月业绩）', desc: '看板周/月维度数据来源，按「类型」字段区分', placeholder: '默认自动匹配「门店周月汇总」' },
  { key: 'ledger', label: '每日对账录入', desc: '台账读取与写回', placeholder: '默认自动匹配「门店每日台账」' },
  { key: 'price', label: '门店档案 · 价目表', desc: '项目价目与售价', placeholder: '默认自动匹配「项目价目表」' },
  { key: 'dsp', label: '投流洞察', desc: '境外投流数据', placeholder: '选择子表或输入 table_id' },
  { key: 'kb', label: 'FAQ 知识库', desc: 'AI 客服问答知识（AI 客服接待 → 知识库）', placeholder: '选择子表或输入 table_id' },
  { key: 'replies', label: 'AI回复记录', desc: 'AI 回复记录 + 待人工接待共用此表', placeholder: '选择子表或输入 table_id' },
  { key: 'queue', label: '待人工接待（不用绑）', desc: '自动读「AI回复记录」表按接待状态筛选', placeholder: '留空即可，不单独绑表' },
  { key: 'appointments', label: '预约表', desc: 'AI 客服接待 → 成交记录，按月展示', placeholder: '选择子表或输入 table_id' },
  { key: 'social', label: '自媒体', desc: '自媒体内容', placeholder: '选择子表或输入 table_id' },
  { key: 'materials', label: '素材', desc: '图片/视频素材', placeholder: '选择子表或输入 table_id' },
  { key: 'push', label: '推送配置', desc: '推送相关配置', placeholder: '选择子表或输入 table_id' },
];

async function load() {
  loading.value = true;
  try {
    const [c, b, s, br, d, m, rec, g] = await Promise.all([
      api.feishuCredentials(), api.bindings(), api.settingStores(), api.brand(), api.dbStatus(), api.metaConfig(), api.recoveryConfig(),
      api.googleConfig().catch(() => null),
    ]);
    credentials.value = c; bindings.value = b; storeList.value = s;
    Object.assign(brandForm, br);
    dbInfo.value = d;
    metaInfo.value = m;
    googleInfo.value = g;
    // 凭证留空回传掩码；保留用户正在输入的密码框为空，提交时留空即沿用旧值
    Object.assign(recoveryForm.mail, rec?.mail || {});
    Object.assign(recoveryForm.sms, rec?.sms || {});
    recoveryForm.mail.pass = '';
    recoveryForm.sms.accessKeySecret = '';
    Object.assign(metaForm, {
      accountId: m?.accountId || '', businessId: m?.businessId || '',
      exchangeRate: m?.exchangeRate || 7.2, conversionAction: m?.conversionAction || '',
      aov: m?.aov || 400,
    });
    if (g) Object.assign(googleForm, {
      clientId: g.clientId || '', customerId: g.customerId || '',
      loginCustomerId: g.loginCustomerId || '', exchangeRate: g.exchangeRate || 7.2,
    });
  } catch (e: any) { ElMessage.error(e.message || '加载失败'); }
  finally { loading.value = false; }
}
onMounted(load);
/* 知识库配置单独加载：升级中间态（新前端 + 旧后端）接口 404 不影响其它设置页内容 */
onMounted(() => {
  api.aiKnowledgeConfig().then(fillKbConfig).catch(() => {});
  api.aiMediaConfig().then(fillAiMediaConfig).catch(() => {});
  api.serviceViewConfig().then(fillServiceViewConfig).catch(() => {});
});

/* AI 助手 / 自媒体 AI 统一知识库：管理员选门店 + 多选门店飞书子表，存系统库配置。 */
const kbForm = reactive<any>({ storeId: '', tableIds: [] });
const kbTables = ref<{ tableId: string; name: string }[]>([]);
const kbTablesLoading = ref(false); const kbSaving = ref(false);
const kbTablesError = ref(''); const kbError = ref(''); const kbStoreName = ref(''); const kbConfigured = ref(false);
function fillKbConfig(d: any) {
  const c = d?.config || {};
  kbForm.storeId = String(c.storeId || '');
  kbForm.tableIds = Array.isArray(c.tableIds) ? [...c.tableIds] : [];
  kbStoreName.value = String(d?.storeName || '');
  kbConfigured.value = kbForm.tableIds.length > 0;
}
async function loadKbTables(force = false) {
  if (!kbForm.storeId || kbTablesLoading.value || (kbTables.value.length && !force)) return;
  kbTablesLoading.value = true; kbTablesError.value = '';
  try {
    const d: any = await api.storeTables(kbForm.storeId);
    kbTables.value = Array.isArray(d?.tables) ? d.tables : [];
    if (!kbTables.value.length) kbTablesError.value = '该门店的多维表格里还没有子表';
  } catch (e: any) { kbTablesError.value = e?.message || '拉取子表失败'; kbTables.value = []; }
  finally { kbTablesLoading.value = false; }
}
function onKbStoreChange() {
  kbTables.value = []; kbForm.tableIds = []; kbTablesError.value = '';
  if (kbForm.storeId) loadKbTables(true);
}
async function saveAiKb() {
  kbSaving.value = true; kbError.value = '';
  try {
    const d: any = await api.saveAiKnowledgeConfig({ storeId: kbForm.storeId, tableIds: [...kbForm.tableIds] });
    fillKbConfig(d);
    kbStoreName.value = String(d?.storeName || storeList.value.find((s: any) => s.id === kbForm.storeId)?.name || '');
    ElMessage.success(kbForm.tableIds.length ? `统一知识库已绑定 ${kbForm.tableIds.length} 张子表，AI 助手与自媒体 AI 立即生效` : '统一知识库已关闭');
  } catch (e: any) { kbError.value = e?.message || '保存失败'; ElMessage.error(kbError.value); }
  finally { kbSaving.value = false; }
}

/* AI 生图/生视频：管理员开关「要求上游 watermark=false」，默认开。 */
const mediaCfg = reactive<any>({ watermarkFree: true });
const mediaSaving = ref(false); const mediaError = ref('');
function fillAiMediaConfig(d: any) { mediaCfg.watermarkFree = d?.config?.watermarkFree !== false; }
async function saveAiMedia() {
  mediaSaving.value = true; mediaError.value = '';
  try {
    const d: any = await api.saveAiMediaConfig({ watermarkFree: !!mediaCfg.watermarkFree });
    fillAiMediaConfig(d);
    ElMessage.success(mediaCfg.watermarkFree ? '已要求上游无水印生成，AI 助手与自媒体 AI 立即生效' : '已改为跟随上游默认水印设置');
  } catch (e: any) { mediaError.value = e?.message || '保存失败'; ElMessage.error(mediaError.value); }
  finally { mediaSaving.value = false; }
}

/* AI 客服接待：五个页签默认读取「最新 N 条」，管理员三选一（20/50/100），默认 20。 */
const serviceViewCfg = reactive<any>({ defaultLimit: 20 });
const serviceViewSaving = ref(false); const serviceViewError = ref('');
function fillServiceViewConfig(d: any) {
  const n = Number(d?.config?.defaultLimit);
  serviceViewCfg.defaultLimit = [20, 50, 100].includes(n) ? n : 20;
}
async function saveServiceView() {
  serviceViewSaving.value = true; serviceViewError.value = '';
  try {
    const d: any = await api.saveServiceViewConfig({ defaultLimit: Number(serviceViewCfg.defaultLimit) });
    fillServiceViewConfig(d);
    ElMessage.success(`客服各页签已改为默认读取最新 ${serviceViewCfg.defaultLimit} 条，刷新页面即生效`);
  } catch (e: any) { serviceViewError.value = e?.message || '保存失败'; ElMessage.error(serviceViewError.value); }
  finally { serviceViewSaving.value = false; }
}

/* Meta 投流配置 */
async function saveMeta() {
  metaSaving.value = true;
  try {
    metaInfo.value = await api.saveMetaConfig({ ...metaForm });
    metaForm.accessToken = '';
    metaTestResult.value = null;
    ElMessage.success('Meta 配置已保存');
  } catch (e: any) { ElMessage.error(e.message || '保存失败'); }
  finally { metaSaving.value = false; }
}
async function testMeta() {
  metaTesting.value = true;
  try {
    metaTestResult.value = await api.metaTest();
    ElMessage.success('Meta 连接正常');
  } catch (e: any) { metaTestResult.value = null; ElMessage.error(e.message || '连接失败'); }
  finally { metaTesting.value = false; }
}

/* Google Ads 投流配置 */
async function saveGoogle() {
  googleSaving.value = true;
  try {
    googleInfo.value = await api.saveGoogleConfig({ ...googleForm });
    googleForm.developerToken = ''; googleForm.clientSecret = ''; googleForm.refreshToken = '';
    googleTestResult.value = null;
    ElMessage.success('Google Ads 配置已保存');
  } catch (e: any) { ElMessage.error(e.message || '保存失败'); }
  finally { googleSaving.value = false; }
}
async function testGoogle() {
  googleTesting.value = true;
  try {
    googleTestResult.value = await api.googleTest();
    ElMessage.success('Google Ads 连接正常');
  } catch (e: any) { googleTestResult.value = null; ElMessage.error(e.message || '连接失败'); }
  finally { googleTesting.value = false; }
}

/* 凭证 */
const credDialog = ref(false);
const credForm = reactive<any>({ id: '', appId: '', appSecret: '', scope: 'platform' });
function openCred(row?: any) {
  Object.assign(credForm, row ? { id: row.id, appId: row.appId, appSecret: '', scope: row.scope } : { id: '', appId: '', appSecret: '', scope: 'platform' });
  credDialog.value = true;
}
async function saveCred() {
  saving.value = true;
  try { await api.saveFeishuCredential(credForm); ElMessage.success('已保存'); credDialog.value = false; await load(); }
  catch (e: any) { ElMessage.error(e.message || '保存失败'); }
  finally { saving.value = false; }
}
async function delCred(row: any) {
  await ElMessageBox.confirm(`删除凭证 ${row.appId}？`, '确认', { type: 'warning' });
  try { await api.deleteCredential(row.id); ElMessage.success('已删除'); await load(); }
  catch (e: any) { ElMessage.error(e.message || '删除失败'); }
}

/* 绑定 */
const bindDialog = ref(false);
const bindForm = reactive<any>({ id: '', storeId: '', appToken: '', baseUrl: '', credentialId: '', tableIds: {} });
const ledgerTables = ref<{ tableId: string; name: string }[]>([]);
const loadingLedger = ref(false);
/* 汇总表标记：仅在下拉里提示该表由系统重算生成聚合行，不再禁止勾选（写入范围由 Skill 决定） */
const summaryTableId = ref('');
function isSummaryTable(t: { tableId: string; name: string }) {
  return (!!summaryTableId.value && t.tableId === summaryTableId.value) || /门店周月汇总|周月汇总/.test(t.name || '');
}
/* 项目价目表列顺序：默认取飞书表格字段顺序，后台调整后存 tableIds.priceColumnOrder，全端生效 */
const priceOrder = ref<string[]>([]);
const priceFields = ref<string[]>([]);
const priceLabels = ref<Record<string, string>>({});
const priceIdField = ref('');
const priceColumnsError = ref('');
const priceColumnsLoading = ref(false);
function resetPriceState() {
  priceOrder.value = []; priceFields.value = []; priceLabels.value = {};
  priceIdField.value = ''; priceColumnsError.value = '';
}

/* AI 客服接待：各表可选列 / 默认可见 / 链接列 / 可编辑列 / 顺序（存 tableIds.serviceColumns）。
   v2.8.61 起语义字段（状态/日期/金额/链接）由后端按飞书真实字段自动识别，绑定弹窗不再手填。 */
const serviceColViews = [
  { key: 'queue', label: '待人工接待' }, { key: 'replies', label: 'AI回复记录' },
  { key: 'kb', label: 'FAQ 知识库' }, { key: 'appointments', label: '预约表 / 成交记录' },
];
const serviceCols = reactive<any>({
  queue: { order: [], visible: [], link: [] }, replies: { order: [], visible: [], link: [] },
  kb: { order: [], visible: [], link: [] }, appointments: { order: [], visible: [], link: [] },
});
/** 面板里展示的完整字段列表（含未勾「可选」的列），顺序即保存后的列顺序。 */
const servicePanel = reactive<Record<string, string[]>>({ queue: [], replies: [], kb: [], appointments: [] });
const serviceTableFields = ref<Record<string, string[]>>({});
const serviceFieldsLoading = ref(false); const serviceFieldsError = ref('');
const serviceColView = ref('replies');
const serviceColFlags = reactive<any>({ optional: {}, visible: {}, link: {}, edit: {} });

function syncServiceFlags() {
  const c = serviceCols[serviceColView.value] || { order: [], visible: [], link: [] };
  for (const k of ['optional', 'visible', 'link', 'edit'] as const) serviceColFlags[k] = {};
  for (const n of servicePanel[serviceColView.value] || []) {
    serviceColFlags.optional[n] = (c.order || []).includes(n);
    serviceColFlags.visible[n] = (c.visible || []).includes(n);
    serviceColFlags.link[n] = (c.link || []).includes(n);
    serviceColFlags.edit[n] = (c.edit || []).includes(n);
  }
}
/** 把当前表的勾选状态落回 serviceCols；edit 只在拿到过后端默认值时才回写。 */
function commitServiceFlags(view: string) {
  const c = serviceCols[view];
  if (!c) return;
  const order = (servicePanel[view] || []).filter((n) => serviceColFlags.optional[n]);
  c.visible = order.filter((n) => serviceColFlags.visible[n]);
  c.link = order.filter((n) => serviceColFlags.link[n]);
  c.order = order;
  if (Array.isArray(c.edit)) c.edit = order.filter((n) => serviceColFlags.edit[n]);
}
watch(serviceColView, (_nv, ov) => { if (ov) commitServiceFlags(ov); syncServiceFlags(); });
function resetServiceState(tableIds?: any) {
  for (const v of serviceColViews) {
    const c = tableIds?.serviceColumns?.[v.key];
    serviceCols[v.key] = {
      order: Array.isArray(c?.order) ? [...c.order] : [],
      visible: Array.isArray(c?.visible) ? [...c.visible] : [],
      link: Array.isArray(c?.link) ? [...c.link] : [],
      // 老绑定没有 edit：保持 undefined，等后端下发默认可编辑列后再落值
      edit: Array.isArray(c?.edit) ? [...c.edit] : undefined,
    };
    servicePanel[v.key] = [...(serviceCols[v.key].order || [])];
  }
  serviceTableFields.value = {}; serviceFieldsError.value = '';
  syncServiceFlags();
}
async function loadServiceFields(force = false) {
  if (!bindForm.storeId || serviceFieldsLoading.value || (Object.keys(serviceTableFields.value).length && !force)) return;
  serviceFieldsLoading.value = true; serviceFieldsError.value = '';
  try {
    const out: Record<string, string[]> = {};
    for (const v of serviceColViews) {
      const d: any = await api.serviceTableFields(bindForm.storeId, v.key);
      out[v.key] = (d?.fields || []).map((f: any) => String(f.name)).filter(Boolean);
      // 飞书新增列补进面板末尾：已保存的列顺序不动，未勾「可选」的仍在面板里可勾
      const panel = servicePanel[v.key] || [];
      servicePanel[v.key] = [...panel, ...out[v.key].filter((n) => !panel.includes(n))];
      // 第一次打开：用服务端「当前生效的可编辑列」做默认勾选，保存时再按管理员勾选覆盖
      if (!Array.isArray(serviceCols[v.key]?.edit)) {
        serviceCols[v.key].edit = Array.isArray(d?.editable) ? [...d.editable] : [];
      }
    }
    serviceTableFields.value = out;
    syncServiceFlags();
  } catch (e: any) { serviceFieldsError.value = e?.message || '拉取字段失败'; }
  finally { serviceFieldsLoading.value = false; }
}
function moveServiceCol(i: number, dir: number) {
  const arr = [...(servicePanel[serviceColView.value] || [])];
  const j = i + dir;
  if (j < 0 || j >= arr.length) return;
  [arr[i], arr[j]] = [arr[j], arr[i]];
  servicePanel[serviceColView.value] = arr;
  commitServiceFlags(serviceColView.value);
}
function saveServiceConfigIntoBinding() {
  commitServiceFlags(serviceColView.value);
  // v2.8.61：不再写 serviceFields（自动识别）；保留老库已存的值，避免一次保存抹掉覆盖配置
  bindForm.tableIds.serviceColumns = JSON.parse(JSON.stringify(serviceCols));
}
async function loadPriceColumns(force = false) {
  if (!bindForm.storeId || priceColumnsLoading.value || (priceOrder.value.length && !force)) return;
  priceColumnsLoading.value = true; priceColumnsError.value = '';
  try {
    const d: any = await api.priceColumns(bindForm.storeId);
    priceFields.value = Array.isArray(d?.fields) ? d.fields : [];
    priceLabels.value = d?.labels || {};
    priceIdField.value = d?.idField || '';
    priceOrder.value = Array.isArray(d?.order) && d.order.length ? [...d.order] : [...priceFields.value];
  } catch (e: any) {
    priceColumnsError.value = e?.message || '拉取字段失败';
    priceOrder.value = []; priceFields.value = [];
  } finally { priceColumnsLoading.value = false; }
}
function movePrice(i: number, dir: number) {
  const j = i + dir;
  // 第 0 项固定为「ID」，其它列不能越过它
  if (i <= 0 || j <= 0 || j >= priceOrder.value.length) return;
  const arr = [...priceOrder.value];
  [arr[i], arr[j]] = [arr[j], arr[i]];
  priceOrder.value = arr;
}
function resetPriceOrder() {
  const arr = [...priceFields.value];
  const n = priceIdField.value;
  if (n) { const k = arr.indexOf(n); if (k >= 0) arr.splice(k, 1); arr.unshift(n); }
  priceOrder.value = arr;
  ElMessage.success('已恢复飞书表格字段顺序（ID 仍固定第一列），点「保存绑定」生效');
}
function onStoreChange() {
  // 换门店后旧子表列表作废，避免下拉里残留上一家门店的子表
  ledgerTables.value = [];
  resetPriceState();
  resetServiceState();
  loadLedgerTables();
  loadPriceColumns();
  loadServiceFields();
}
async function loadLedgerTables(force = false) {
  if (!bindForm.storeId || loadingLedger.value || (ledgerTables.value.length && !force)) return;
  loadingLedger.value = true;
  try {
    const data = await api.storeTables(bindForm.storeId);
    ledgerTables.value = data.tables || [];
    summaryTableId.value = String((data as any).summaryTableId || '');
    // 保留旧版自动建议：仅在对账子表为空时补上，其它模块留给各自名称匹配
    if (!bindForm.tableIds.ledger) {
      const hit = (data.tables || []).find((t: any) => t.name.includes('门店每日台账') || t.name.includes('台账') || t.name.includes('对账'));
      if (hit) bindForm.tableIds.ledger = hit.tableId;
    }
  } catch { ledgerTables.value = []; }
  finally { loadingLedger.value = false; }
}
function openBinding(row?: any) {
  if (row) Object.assign(bindForm, { id: row.id, storeId: row.storeId, appToken: row.appToken, baseUrl: row.baseUrl, credentialId: row.credentialId, tableIds: { ...row.tableIds } });
  else Object.assign(bindForm, { id: '', storeId: '', appToken: '', baseUrl: '', credentialId: '', tableIds: {} });
  // 老库可能把多选存成逗号串 / JSON 串；多选下拉的 v-model 必须是数组，否则回显与保存会少项
  const rt = bindForm.tableIds.reconcileTargets;
  if (rt !== undefined && !Array.isArray(rt)) {
    let list: any[] = [];
    if (typeof rt === 'string' && rt.trim()) {
      try { const p = JSON.parse(rt); list = Array.isArray(p) ? p : [rt]; }
      catch { list = rt.split(/[,，]/); }
    }
    bindForm.tableIds.reconcileTargets = list.filter((x: any) => x !== null && x !== undefined).map((x: any) => String(x).trim()).filter(Boolean);
  }
  ledgerTables.value = [];
  resetPriceState();
  resetServiceState(row?.tableIds);
  bindDialog.value = true;
  // 已保存的绑定可直接拉取子表；新建绑定需先填 app_token 并保存后再回来选
  if (bindForm.id && bindForm.storeId) { loadLedgerTables(); loadPriceColumns(); loadServiceFields(); }
}
async function saveBinding() {
  // 有字段才写，避免新建绑定时用空数组覆盖已有配置
  if (priceOrder.value.length) bindForm.tableIds.priceColumnOrder = [...priceOrder.value];
  saveServiceConfigIntoBinding();
  saving.value = true;
  try {
    const r: any = await api.saveBinding(bindForm);
    const saved = Array.isArray(r?.reconcileTargets) ? r.reconcileTargets.length : (bindForm.tableIds.reconcileTargets?.length || 0);
    ElMessage.success(`绑定已保存（对账写入目标表 ${saved} 张）`);
    bindDialog.value = false; await load();
  }
  catch (e: any) { ElMessage.error(e.message || '保存失败'); }
  finally { saving.value = false; }
}
async function delBinding(row: any) {
  await ElMessageBox.confirm(`解绑 ${row.storeName} 的表格？数据仍保留在飞书。`, '确认', { type: 'warning' });
  try { await api.deleteBinding(row.id); ElMessage.success('已解绑'); await load(); }
  catch (e: any) { ElMessage.error(e.message || '解绑失败'); }
}
function openBase(row: any) { if (row.baseUrl) window.open(row.baseUrl, '_blank'); else ElMessage.warning('未填写表格链接'); }

/* 品牌 */
async function saveBrand() {
  saving.value = true;
  try { await api.saveBrand(brandForm); ElMessage.success('品牌设置已保存'); }
  catch (e: any) { ElMessage.error(e.message || '保存失败'); }
  finally { saving.value = false; }
}

/* 找回密码通道 */
async function saveRecovery() {
  saving.value = true;
  try {
    await api.saveRecoveryConfig({ mail: recoveryForm.mail, sms: recoveryForm.sms });
    ElMessage.success('找回密码配置已保存（加密存储）');
    await load();
  } catch (e: any) { ElMessage.error(e.message || '保存失败'); }
  finally { saving.value = false; }
}
async function testRecoveryMail() {
  mailTesting.value = true;
  try {
    const r = await api.testRecoveryMail({ mail: recoveryForm.mail });
    ElMessage.success(r?.message || '邮件通道连接成功');
  } catch (e: any) { ElMessage.error(e.message || '连接失败'); }
  finally { mailTesting.value = false; }
}

/* 系统升级 */
const upgradeInfo = ref<any>(null);
const upgrading = ref(false);
const checking = ref(false);
const logDialog = ref(false);
const upgradeLog = ref('');
let upgradeTimer: any = null;
const stageMap: Record<string, number> = { '准备': 5, '启动': 8, '拉取代码': 20, '构建前端': 45, '构建后端': 70, '发布前端': 88, '重启服务': 96, '完成': 100 };
function upgradeStagePercent(stage: string) { return stageMap[stage] || (stage ? 50 : 10); }

async function refreshUpgrade(silent = false, force = false) {
  try { upgradeInfo.value = await api.upgradeStatus(force); }
  catch (e: any) { if (!silent) ElMessage.error(e.message || '状态获取失败'); }
}
/** 手动检查更新：强制绕过 3 分钟缓存，直接问 GitHub 最新版本。 */
async function checkUpdate() {
  checking.value = true;
  try {
    await refreshUpgrade(true, true);
    const v = upgradeInfo.value;
    if (!v) return;
    if (v.hasUpdate) ElMessage({ message: `发现新版本：${v.version || '当前'} → ${v.remoteVersion || v.remoteCommit || '最新'}，点「一键升级到最新版」即可`, duration: 7000 });
    else if (v.hasUpdate === false) ElMessage.success(`已是最新版本 ${v.version || ''}`);
    else ElMessage.warning(`暂时无法确认版本（${v.checkError || '远端未返回'}），可点「重新拉取并升级」`);
  } finally { checking.value = false; }
}

async function doUpgrade() {
  await ElMessageBox.confirm(
    '将从 GitHub 拉取最新版本并重建系统，期间服务中断约 1 分钟、数据不会丢失。确定继续？',
    '一键升级', { type: 'warning', confirmButtonText: '开始升级', cancelButtonText: '取消' },
  );
  upgrading.value = true;
  try {
    await api.upgradeTrigger();
    ElMessage.success('升级已启动，正在跟踪进度…');
    upgradeInfo.value = { ...(upgradeInfo.value || {}), state: 'running', stage: '启动', message: '升级任务已启动…' };
    startPolling();
  } catch (e: any) { ElMessage.error(e.message || '无法启动升级'); }
  finally { upgrading.value = false; }
}

function startPolling() {
  stopPolling();
  upgradeTimer = setInterval(async () => {
    try {
      const s = await api.upgradeStatus();
      upgradeInfo.value = s;
      if (s.state === 'success') {
        stopPolling();
        ElMessage.success('升级完成，请按 Ctrl+F5 刷新页面');
      } else if (s.state === 'error') {
        stopPolling();
        ElMessage.error('升级失败，请查看日志');
      }
    } catch { /* 升级时服务会短暂中断，忽略轮询失败，下轮继续 */ }
  }, 3000);
}
function stopPolling() { if (upgradeTimer) { clearInterval(upgradeTimer); upgradeTimer = null; } }

async function openUpgradeLog() { await loadUpgradeLog(); logDialog.value = true; }
async function loadUpgradeLog() {
  try { upgradeLog.value = (await api.upgradeLog()).log || ''; }
  catch (e: any) { upgradeLog.value = '日志获取失败：' + (e.message || ''); }
}

// 进入页面时加载状态；若后台正在升级则自动续上轮询
onMounted(async () => { await refreshUpgrade(true, true); if (upgradeInfo.value?.state === 'running') startPolling(); });
// 每次切到「系统升级」标签都强制查一次，避免 3 分钟缓存导致看不到新版本提示
watch(tab, (t) => {
  if (t === 'upgrade' && upgradeInfo.value?.state !== 'running') void refreshUpgrade(true, true);
  if (t === 'aikb' && kbForm.storeId) void loadKbTables();
});
onUnmounted(stopPolling);
</script>
<style scoped>
.upgrade-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:12px 0 18px}
.upgrade-grid>div{background:var(--panel2,#F7F9F7);border:1px solid var(--line2,#e8ece9);border-radius:10px;padding:11px 13px;display:flex;flex-direction:column;gap:4px}
.upgrade-grid span{font-size:12px;color:var(--ink2,#6B7B74)}
.upgrade-grid b{font-size:14px;color:var(--ink,#1F2A26)}
.upgrade-grid b.ok{color:#1D9E75}.upgrade-grid b.warn{color:#c98a1e}
.upgrade-progress{padding:12px 14px;border-radius:10px;background:#F4F9F7;border:1px solid #cfe6dc;margin-bottom:6px}
.upgrade-progress p{margin:0 0 10px;font-size:13px;color:var(--ink,#1F2A26)}
.upgrade-progress.error{background:#FDF3F0;border-color:#f0c4b8}
.upgrade-log{background:#1F2A26;color:#D6E4DE;padding:14px;border-radius:8px;font-size:12px;line-height:1.6;max-height:440px;overflow:auto;white-space:pre-wrap;word-break:break-all;margin:0}
.subtable-box{width:100%;border:1px solid var(--line2,#e8ece9);border-radius:10px;padding:12px;background:var(--panel2,#F7F9F7)}
.subtable-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:10px}
.subtable-head .mini-note{flex:1;line-height:1.6}
.subtable-row{display:flex;align-items:center;gap:12px;padding:8px 0;border-top:1px dashed var(--line2,#e8ece9)}
.subtable-label{width:150px;flex-shrink:0;display:flex;flex-direction:column;gap:2px}
.subtable-label b{font-size:13px;color:var(--ink,#1F2A26)}
.subtable-label span{font-size:11px;color:var(--ink2,#6B7B74)}
.price-order-box{width:100%;border:1px solid var(--line2,#e8ece9);border-radius:10px;padding:12px;background:var(--panel2,#F7F9F7)}
.price-order-box>.mini-note{line-height:1.7;margin-bottom:8px}
.price-order-row{display:flex;align-items:center;gap:8px;padding:6px 0;border-top:1px dashed var(--line2,#e8ece9)}
.po-idx{width:22px;height:22px;flex:0 0 22px;border-radius:6px;background:#E6EFEA;color:#2E7D6B;font-size:11px;font-weight:700;display:flex;align-items:center;justify-content:center}
.po-name{flex:1;display:flex;align-items:baseline;gap:8px;min-width:0}
.po-name b{font-size:13px;color:var(--ink,#1F2A26)}
.po-name span{font-size:11px;color:var(--ink2,#6B7B74);word-break:break-all}
.po-fixed{font-size:11px;color:#2E7D6B;background:var(--green-l,#EAF5F0);border-radius:5px;padding:2px 6px;white-space:nowrap}
.recover-grid{display:grid;grid-template-columns:1fr 1fr;gap:4px 16px}
.recover-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
@media(max-width:640px){.recover-grid{grid-template-columns:1fr}}
</style>
