## Business Modules

以下 JSON 定义唯一可选模块；id 稳定，description 说明边界，children 表达层级。

```json
{
  "version": 1,
  "modules": [
    {"id":"metadata","name":"元数据","description":"元数据定义、定位和服务；imeta 查询实现、特征运行机制、框架能力分别归对应主题。","children":[
      {"id":"metadata-model","name":"元数据模型","description":"模型组成及对象关系；能确定具体对象时选择以下子模块。","children":[
        {"id":"metadata-component","name":"组件、应用与领域","description":"元数据组件、应用、Domain、子模型、组件 scope 与模型边界。"},
        {"id":"metadata-object","name":"元数据业务对象","description":"业务对象、主实体、实体结构及其聚合边界；"},
        {"id":"metadata-class","name":"元数据实体","description":"业务对象、主实体、实体结构及其聚合边界；"},
        {"id":"metadata-property","name":"属性与类型","description":"属性定义、业务类型、数据类型、枚举和字段语义；"},
        {"id":"metadata-term","name":"标签 Term","description":"元数据 Term、标签值、继承、合并、覆盖与运行语义；不指知识库业务标签。"},
        {"id":"metadata-relation","name":"关系、接口与继承","description":"关联、引用、主子关系、接口、继承、实现的建模语义；"},
        {"id":"metadata-constraint","name":"约束","description":"主键、唯一约束、业务主键、分词约束、isUnique、UnionKey 等约束语义。"}
      ]},
      {"id":"metadata-lifecycle","name":"元数据生命周期","description":"设计态、运行态、租户级、系统级元数据、元数据合并逻辑、Mongo/RDB、数据一致性及同步边界。"},
      {"id":"metadata-api","name":"元数据API与SDK","description":"元数据SDK、对外 API；数据查询执行归 imeta。"},
      {"id":"metadata-cache","name":"元数据缓存","description":"元数据缓存机制、缓存更新、缓存失效、缓存一致性"},
      {"id":"metadata-script","name":"元数据脚本","description":"元数据脚本格式、脚本执行机制、脚本执行常见问题"},
      {"id":"metadata-governance","name":"构建、发布与治理","description":"元数据设计器、应用构建、扩展应用、产品包、发布安装升级回滚、元数据迁移。"},
      {"id":"metadata-special","name":"元数据特殊配置","description":"元数据特殊配置、FilterKey、多选引用、新老架构属性、计算列、多语、复合对象、平行表、动态类型、特征字段 等元数据定义。"}
    ]},
    {"id":"imeta","name":"imeta","description":"QuerySchema 与 YonQL、元数据驱动查询和数据访问链路；元数据对象定义、特征分配和框架扩展归其他主题。","children":[
      {"id":"imeta-config","name":"生命周期与参数配置","description":"自动装配、配置类、查询执行器初始化、Entity/Property Profile、查询仓配置。"},
      {"id":"imeta-queryschema","name":"QuerySchema示例及能力边界","description":"QuerySchema 示例使用规则"},
      {"id":"imeta-yonql","name":"YonQL示例及能力边界","description":"YonQL/YQL 使用规则"},
      {"id":"imeta-query","name":"查询执行链路","description":"从输入到 SQL 执行和结果的整体链路；局部实现优先选择以下子模块。","children":[
        {"id":"imeta-tree","name":"查询树构建","description":"QueryParser、预处理、QueryTree、PhysicalTree、查询节点和条件组构建。"},
        {"id":"imeta-sql","name":"SQL 构建与执行","description":"QuerySqlBuilder、表名别名、JOIN、分页 Count、参数绑定、数据库方言和 SQL 执行。"},
        {"id":"imeta-result","name":"结果转换与回填","description":"ResultSet、Processor、类型转换、字段映射、二次查询和引用结果回填。"}
      ]},
      {"id":"imeta-operation","name":"新增、删除、更新链路","description":"imeta中的新增、删除、更新链路","children":[
        {"id":"imeta-add","name":"新增链路","description":"新增链路"},
        {"id":"imeta-delete","name":"删除链路","description":"删除链路"},
        {"id":"imeta-update","name":"更新链路","description":"更新链路"}
      ]},
      {"id":"imeta-isolation","name":"跨域查询","description":"跨域查询、域和服务隔离"},
      {"id":"imeta-partition","name":"隔离属性","description":"租户逻辑删除、Partition条件"},
      {"id":"imeta-character","name":"特征属性处理","description":"imeta中对特征属性的处理"},
      {"id":"imeta-multilang","name":"多语属性处理","description":"imeta中对多语属性的处理"},
      {"id":"imeta-quote-list","name":"多选引用属性处理","description":"imeta中对多选引用属性的处理"},
      {"id":"imeta-new-arch","name":"新老架构属性处理","description":"imeta中新老架构属性的处理"},
      {"id":"imeta-expression","name":"计算属性处理","description":"imeta中对计算属性的处理"},
      {"id":"imeta-address","name":"复合属性处理","description":"imeta中对复合属性的处理"},
      {"id":"imeta-special","name":"其它特殊处理逻辑","description":"其它特殊的查询实现。"}
    ]},
    {"id":"feature","name":"特征","description":"动态扩展属性体系的模型、存储、分配、同步和迁移；仅查询特征字段时优先归 imeta。","children":[
      {"id":"feature-model","name":"特征定位及概念","description":"特征、特征值、特征组、分类树、自由项、选配项、自定义项及业务对象关联。"},
      {"id":"feature-storage","name":"特征存储结构","description":"特征存储策略与字段位置、占位表、弹性表、扩表、分片、私有公共域以及占位一致性。"},
      {"id":"feature-compress","name":"压缩存储","description":"特征压缩表、压缩存储开关、压缩与非压缩架构转换、压缩表数据迁移、压缩表查询及压缩表扩展。"},
      {"id":"feature-allocate","name":"分配、取消与级联","description":"特征分配、取消分配、策略校验、业务对象或实体分配、财务供应链级联。"},
      {"id":"feature-sync","name":"同步与白名单","description":"特征同步任务、全量增量同步、白名单及同步结果一致性。"},
      {"id":"feature-integrate","name":"接口与框架对接","description":"特征专用 API、MDD/YPD/标准服务对接、特征 VM 与展示适配。"},
      {"id":"feature-migrate","name":"升级与迁移","description":"特征升级、迁移顺序、配置迁移、自检预检、环境迁移与数据修复。"}
    ]},
    {"id":"framework","name":"开发框架","description":"标准服务、MDD、YPD、扩展和 UI 参照；元数据治理与特征专用机制归对应主题。","children":[
      {"id":"standard-service","name":"标准服务","description":"业务对象通用 CRUD、编码、草稿、历史、审批打印、导入导出、权限和业务日志。"},
      {"id":"mdd","name":"MDD","description":"MDD 定位、接入、默认功能与系统租户能力；规则插件的共性机制归扩展子模块。"},
      {"id":"ypd","name":"YPD","description":"YPD 接入、开发模型、通用 API、发布运行期、生命周期及 MDD/YPD 差异。"},
      {"id":"framework-extension","name":"Rule、Plugin 与 Action","description":"规则链、覆盖增强、插件加载、动作编排、扩展点绑定、作用域和执行顺序。"},
      {"id":"framework-ui","name":"UI、ViewModel 与参照","description":"UI 模板、页面模型、前后端协议、单多选参照、pub_ref、参照扩展及引用检查。"}
    ]},
    {"id":"development-guidelines","name":"开发规范","description":"后端开发规范（非框架开发，指通用的开发规范）、编码、日志、异常、二方包管理、数据库开发规范、脚本规范等"},
    {"id":"platform-other","name":"其它模块","description":"平台共用能力与其它独立模块。按主要职责选子节点；元数据、imeta、特征或开发框架的专有实现归原主题。","children":[
      {"id":"platform-code-rule","name":"编码规则","description":"编码规则配置、单据号生成及重复编码排查；不指源码编码规范或元数据对象标识。"},
      {"id":"platform-config-migration","name":"配置迁移","description":"平台或应用配置的跨环境迁移、依赖和一致性；业务数据导入导出、元数据或特征专用迁移归各自模块。"},
      {"id":"platform-function","name":"函数","description":"平台通用函数定义、参数和调用；QuerySchema 或 SQL 查询函数归 imeta。"},
      {"id":"platform-formula","name":"公式","description":"业务公式配置、表达式校验和求值；计算属性的查询实现归 imeta-expression。"},
      {"id":"platform-import-export","name":"导入导出","description":"业务数据导入导出、模板映射、校验与异常处理；平台配置迁移归配置迁移。"},
      {"id":"platform-frontend","name":"前端框架","description":"平台前端接入、组件、页面扩展及前后端交互；模板配置归 UI 模板，服务端框架机制归开发框架。"},
      {"id":"platform-multilang","name":"多语","description":"平台翻译、词条、语言配置及多语展示；元数据多语定义和 imeta 多语属性处理归原主题。"},
      {"id":"platform-print-template","name":"打印模板","description":"打印模板（模版）的设计、数据绑定、打印输出及异常；不指 UI 页面模板。"},
      {"id":"platform-business-flow","name":"业务流","description":"业务流配置、业务对象与单据的上下游关联和流转；审批节点、任务及审批路径归工作流。"},
      {"id":"platform-permission","name":"权限","description":"功能、数据、字段权限及角色授权和鉴权排查；查询中租户隔离条件的实现归 imeta-partition。"},
      {"id":"platform-workflow","name":"工作流","description":"审批流程配置、节点、任务、流转、待办及流程异常；业务单据上下游衔接归业务流。"},
      {"id":"platform-basic-data","name":"基础档案","description":"通用基础档案定义、维护与使用；元数据实体定义和通用参照实现归原主题。"},
      {"id":"platform-ui-template","name":"UI 模板","description":"UI 模板（模版）的结构、配置、展示和同步；通用 ViewModel、协议与参照机制归开发框架。"},
      {"id":"platform-workbench","name":"工作台","description":"工作台页面、功能入口、菜单组织及使用配置；通用前端实现归前端框架。"},
      {"id":"platform-message","name":"消息平台","description":"消息模板、消息发送接收、通知与投递排查；仅触发消息的流程说明归对应流程模块。"},
      {"id":"platform-app-build","name":"应用构建","description":"应用创建、扩展、自建、产品包及应用级发布安装；元数据模型治理和特有发布逻辑归元数据。"}
    ]},
    {"id":"unclassified","name":"未分类","description":"无法匹配定义范围、分类依据不足、字典无效或分类调用失败的内容。"}
  ]
}
```
