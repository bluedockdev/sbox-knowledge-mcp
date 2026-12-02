// Deserialized AssemblySchema models
// Mirrors the JSON output from our pipeline (which serializes from Facepunch.AssemblySchema)

export interface Documentation {
  Summary?: string;
  Remarks?: string;
  Return?: string;
  Params?: Record<string, string>;
  Examples?: string[];
  Xml?: string;
}

export interface Attribute {
  FullName: string;
  ConstructorArguments?: (string | number | boolean)[];
  Blob?: string;
  NamedArguments?: unknown[];
}

export interface GenericParameter {
  Name: string;
  Position: number;
  Flags: string;
  Constraints: string[];
  Attributes?: Attribute[];
}

export interface ApiMetadata {
  Accessibility?: string;
  ExternallyVisible?: boolean;
  Obsolete?: boolean;
  GenericParameters?: GenericParameter[];
  MetadataFlags?: number;
}

export interface Parameter {
  Name: string;
  Type: string;
  Out?: boolean;
  In?: boolean;
  Ref?: boolean;
  Default?: string;
  Optional?: boolean;
  MetadataFlags?: number;
  Attributes?: Attribute[];
}

export interface ApiMethod extends ApiMetadata {
  FullName: string;
  Name: string;
  ReturnType: string;
  IsPublic: boolean;
  IsProtected: boolean;
  IsStatic: boolean;
  IsVirtual: boolean;
  IsOverride: boolean;
  IsExtension: boolean;
  DeclaringType: string;
  DocId?: string;
  Documentation?: Documentation;
  Attributes?: Attribute[];
  ReturnAttributes?: Attribute[];
  CallingConvention?: number;
  RequiredParameterCount?: number;
  Parameters: Parameter[];
}

export interface ApiConstructor extends ApiMetadata {
  FullName: string;
  Name: string;
  IsPublic: boolean;
  IsStatic: boolean;
  DeclaringType: string;
  DocId?: string;
  Attributes?: Attribute[];
  ReturnAttributes?: Attribute[];
  CallingConvention?: number;
  RequiredParameterCount?: number;
  Parameters: Parameter[];
}

export interface ApiProperty extends ApiMetadata {
  FullName: string;
  Name: string;
  ReturnType: string;
  IsPublic: boolean;
  IsProtected: boolean;
  IsStatic: boolean;
  IsVirtual: boolean;
  IsOverride: boolean;
  DeclaringType: string;
  DocId?: string;
  Documentation?: Documentation;
  Attributes?: Attribute[];
  Parameters?: Parameter[];
  CallingConvention?: number;
  Accessors?: Record<string, ApiMethod>;
}

export interface ApiField extends ApiMetadata {
  FullName: string;
  Name: string;
  FieldType: string;
  IsPublic: boolean;
  IsProtected: boolean;
  IsStatic: boolean;
  DeclaringType: string;
  DocId?: string;
  Documentation?: Documentation;
  Attributes?: Attribute[];
  Constant?: string;
}

export interface ApiType extends ApiMetadata {
  FullName: string;
  Name: string;
  Namespace: string;
  BaseType?: string;
  IsPublic: boolean;
  IsStatic: boolean;
  IsAttribute: boolean;
  IsClass: boolean;
  IsInterface: boolean;
  IsAbstract: boolean;
  IsSealed: boolean;
  IsEnum: boolean;
  IsValueType: boolean;
  Group?: string;
  Assembly?: string;
  DocId?: string;
  Documentation?: Documentation;
  Attributes?: Attribute[];
  Methods: ApiMethod[];
  Constructors: ApiConstructor[];
  Properties: ApiProperty[];
  Fields: ApiField[];
  Interfaces?: string[];
  Events?: ApiProperty[];
}

// Search-optimized index structures

export interface TypeIndexEntry {
  FullName: string;
  Name: string;
  Namespace: string;
  BaseType?: string;
  Summary?: string;
  IsClass: boolean;
  IsInterface: boolean;
  IsEnum: boolean;
  IsStruct: boolean;
  Group?: string;
  Assembly?: string;
  DocId?: string;
}

export interface SearchIndexEntry {
  id: string;           // FullName of the type or member
  kind: 'type' | 'method' | 'property' | 'field' | 'constructor';
  tokens: string[];     // pre-tokenized search tokens
}

export interface AttributeIndexEntry {
  id: string;           // FullName of the decorated member
  attribute: string;    // FullName of the attribute
  targetType: string;   // DeclaringType
}

export interface ApiIndex {
  version: string;
  builtAt: string;
  sourceUrl: string;
  types: Record<string, TypeIndexEntry>;
  searchIndex: SearchIndexEntry[];
  attributeIndex: AttributeIndexEntry[];
  typeCount: number;
  memberCount: number;
}

// sbox-docs index

export interface DocSection {
  heading: string;
  content: string;
}

export interface DocEntry {
  id: string;            // path without .md, e.g. "networking/rpc-messages"
  title: string;         // from frontmatter or first heading
  category: string;      // top-level directory, e.g. "networking"
  source: string;        // source repo name, e.g. "sbox-docs" or "shaders"
  path: string;          // relative path incl. .md
  icon?: string;
  sections: DocSection[];
}

export interface DocSource {
  name: string;          // stable name, used as filter, e.g. "sbox-docs"
  url: string;           // clone URL
  subdir?: string;       // subdir within repo containing the .md files (default repo root)
}

export interface DocsIndex {
  version: string;
  builtAt: string;
  sources: DocSource[];
  docs: DocEntry[];
  docCount: number;
  sectionCount: number;
}
