using System.Collections.Immutable;
using System.Reflection;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Text.Json;
using System.Xml;
using System.Xml.Linq;

internal record AssemblyInput(string Dll, string? Xml);

internal sealed class MetadataApi(MetadataReader reader, Dictionary<string, XElement> docs, IReadOnlyDictionary<string, PrimitiveTypeCode> enums)
{
    private readonly Signatures exact = new(true, enums);
    private readonly Signatures xmlSignature = new(false, enums);

    public static void Write(AssemblyInput input, Utf8JsonWriter writer, JsonSerializerOptions options, IReadOnlyDictionary<string, PrimitiveTypeCode> enums)
    {
        using var file = File.Open(input.Dll, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var pe = new PEReader(file, PEStreamOptions.PrefetchEntireImage);
        var metadata = pe.GetMetadataReader();
        var definition = metadata.GetAssemblyDefinition();
        var docs = new Dictionary<string, XElement>(StringComparer.Ordinal);
        if (input.Xml is { } path)
        {
            using var xml = XmlReader.Create(path, new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit });
            var doc = XDocument.Load(xml, LoadOptions.PreserveWhitespace);
            if (doc.Root?.Element("assembly")?.Element("name")?.Value == metadata.GetString(definition.Name))
                foreach (var member in doc.Descendants("member"))
                    if ((string?)member.Attribute("name") is { } id) docs.TryAdd(id, member);
        }
        var api = new MetadataApi(metadata, docs, enums);
        JsonSerializer.Serialize(writer, new
        {
            Name = metadata.GetString(definition.Name),
            Version = definition.Version.ToString(),
            Mvid = metadata.GetGuid(metadata.GetModuleDefinition().Mvid),
            SandboxAssemblyRules = CompilerEvidence.Read(metadata, pe),
            References = metadata.AssemblyReferences.Select(h => metadata.GetString(metadata.GetAssemblyReference(h).Name)),
            Resources = metadata.ManifestResources.Select(h => metadata.GetString(metadata.GetManifestResource(h).Name)),
            Attributes = api.Attributes(definition.GetCustomAttributes()),
            Types = metadata.TypeDefinitions.Select(h => (Handle: h, Type: metadata.GetTypeDefinition(h)))
                .Where(pair => metadata.GetString(pair.Type.Name) != "<Module>")
                .Select(pair => api.Type(pair.Handle, pair.Type)),
        }, options);
    }

    internal static IReadOnlyDictionary<string, PrimitiveTypeCode> EnumTypes(AssemblyInput[] inputs)
    {
        var provider = new Signatures(true);
        var types = new Dictionary<string, PrimitiveTypeCode>(StringComparer.Ordinal)
        {
            ["System.AttributeTargets"] = PrimitiveTypeCode.Int32,
            ["System.ComponentModel.EditorBrowsableState"] = PrimitiveTypeCode.Int32,
            ["System.Diagnostics.DebuggableAttribute.DebuggingModes"] = PrimitiveTypeCode.Int32,
            ["System.Runtime.InteropServices.LayoutKind"] = PrimitiveTypeCode.Int32,
            ["System.Runtime.InteropServices.UnmanagedType"] = PrimitiveTypeCode.Int32,
        };
        var conflicts = new HashSet<string>();
        foreach (var input in inputs)
        {
            using var file = File.Open(input.Dll, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var pe = new PEReader(file, PEStreamOptions.PrefetchMetadata);
            var metadata = pe.GetMetadataReader();
            foreach (var handle in metadata.TypeDefinitions)
            {
                var type = metadata.GetTypeDefinition(handle);
                if (provider.Type(metadata, type.BaseType) != "System.Enum") continue;
                foreach (var fieldHandle in type.GetFields())
                {
                    var field = metadata.GetFieldDefinition(fieldHandle);
                    if (metadata.GetString(field.Name) != "value__") continue;
                    var underlying = field.DecodeSignature(provider, null);
                    if (!underlying.StartsWith("System.") || !Enum.TryParse(underlying[7..], out PrimitiveTypeCode code)) continue;
                    var name = provider.Type(metadata, handle);
                    if (types.TryGetValue(name, out var prior) && prior != code) conflicts.Add(name);
                    types[name] = code;
                }
            }
        }
        foreach (var name in conflicts) types.Remove(name);
        return types;
    }

    private object Type(TypeDefinitionHandle handle, TypeDefinition type)
    {
        var name = reader.GetString(type.Name);
        var fullName = exact.Type(reader, handle);
        var namespaceType = type;
        while (namespaceType.IsNested) namespaceType = reader.GetTypeDefinition(namespaceType.GetDeclaringType());
        var ns = reader.GetString(namespaceType.Namespace);
        var baseType = exact.Type(reader, type.BaseType);
        var access = TypeAccess(type.Attributes);
        var attributes = Attributes(type.GetCustomAttributes());
        var isInterface = type.Attributes.HasFlag(TypeAttributes.Interface);
        var isAbstract = type.Attributes.HasFlag(TypeAttributes.Abstract);
        var isSealed = type.Attributes.HasFlag(TypeAttributes.Sealed);
        var docId = "T:" + fullName;
        var methods = type.GetMethods().Select(h => Method(h, fullName)).ToArray();
        var enclosing = type;
        var visible = ExternallyVisible(access);
        while (enclosing.IsNested)
        {
            enclosing = reader.GetTypeDefinition(enclosing.GetDeclaringType());
            visible &= ExternallyVisible(TypeAccess(enclosing.Attributes));
        }

        return new
        {
            Name = name, FullName = fullName, Namespace = ns, BaseType = baseType, DocId = docId,
            Assembly = reader.GetString(reader.GetAssemblyDefinition().Name),
            Accessibility = access, ExternallyVisible = visible, IsPublic = access == "public", IsInterface = isInterface,
            IsClass = !isInterface && baseType is not ("System.Enum" or "System.ValueType"),
            IsAbstract = isAbstract, IsSealed = isSealed, IsStatic = isAbstract && isSealed,
            IsEnum = baseType == "System.Enum", IsValueType = baseType is "System.Enum" or "System.ValueType",
            IsAttribute = baseType == "System.Attribute", MetadataFlags = (int)type.Attributes,
            Interfaces = type.GetInterfaceImplementations().Select(h => exact.Type(reader, reader.GetInterfaceImplementation(h).Interface)),
            GenericParameters = Generics(type.GetGenericParameters()), Attributes = attributes, Obsolete = IsObsolete(attributes),
            Documentation = Documentation(docId),
            Methods = methods.Where(m => m.Name is not (".ctor" or ".cctor")),
            Constructors = methods.Where(m => m.Name is ".ctor" or ".cctor"),
            Fields = type.GetFields().Select(h => Field(reader.GetFieldDefinition(h), fullName)),
            Properties = type.GetProperties().Select(h => Property(reader.GetPropertyDefinition(h), fullName)),
            Events = type.GetEvents().Select(h => Event(reader.GetEventDefinition(h), fullName)),
        };
    }

    private Member Method(MethodDefinitionHandle handle, string type)
    {
        var method = reader.GetMethodDefinition(handle);
        var name = reader.GetString(method.Name);
        var signature = method.DecodeSignature(exact, null);
        var docSignature = method.DecodeSignature(xmlSignature, null);
        var parameters = method.GetParameters().Select(reader.GetParameter).ToDictionary(p => p.SequenceNumber);
        var xmlName = name.Replace('.', '#');
        var arity = signature.GenericParameterCount;
        var docId = $"M:{type}.{xmlName}{(arity == 0 ? "" : $"``{arity}")}{Arguments(docSignature.ParameterTypes)}";
        if (name is "op_Implicit" or "op_Explicit") docId += "~" + docSignature.ReturnType;
        return new Member(type, name, docId, MemberAccess((int)method.Attributes), Attributes(method.GetCustomAttributes()), Documentation(docId))
        {
            MetadataFlags = (int)method.Attributes,
            IsStatic = method.Attributes.HasFlag(MethodAttributes.Static),
            IsVirtual = method.Attributes.HasFlag(MethodAttributes.Virtual),
            IsOverride = method.Attributes.HasFlag(MethodAttributes.Virtual) && !method.Attributes.HasFlag(MethodAttributes.NewSlot),
            Parameters = signature.ParameterTypes.Select((p, i) => Parameter(p, parameters.TryGetValue(i + 1, out var parameter) ? parameter : null)).ToArray(),
            ReturnType = signature.ReturnType,
            ReturnAttributes = parameters.TryGetValue(0, out var result) ? Attributes(result.GetCustomAttributes()) : null,
            CallingConvention = signature.Header.RawValue,
            RequiredParameterCount = signature.RequiredParameterCount,
            GenericParameters = Generics(method.GetGenericParameters()),
        };
    }

    private Member Field(FieldDefinition field, string type)
    {
        var name = reader.GetString(field.Name);
        var docId = $"F:{type}.{name}";
        return new Member(type, name, docId, MemberAccess((int)field.Attributes), Attributes(field.GetCustomAttributes()), Documentation(docId))
        {
            FieldType = field.DecodeSignature(exact, null),
            MetadataFlags = (int)field.Attributes,
            IsStatic = field.Attributes.HasFlag(FieldAttributes.Static),
            Constant = Constant(field.GetDefaultValue()),
        };
    }

    private Member Property(PropertyDefinition property, string type)
    {
        var name = reader.GetString(property.Name);
        var signature = property.DecodeSignature(exact, null);
        var accessors = property.GetAccessors();
        var docId = $"P:{type}.{name.Replace('.', '#')}{Arguments(property.DecodeSignature(xmlSignature, null).ParameterTypes)}";
        return WithAccessors(new Member(type, name, docId, "unknown", Attributes(property.GetCustomAttributes()), Documentation(docId))
        {
            ReturnType = signature.ReturnType,
            MetadataFlags = (int)property.Attributes,
            Parameters = signature.ParameterTypes.Select(p => Parameter(p, null)).ToArray(),
            CallingConvention = signature.Header.RawValue,
        }, ("get", accessors.Getter), ("set", accessors.Setter));
    }

    private Member Event(EventDefinition evt, string type)
    {
        var name = reader.GetString(evt.Name);
        var docId = $"E:{type}.{name.Replace('.', '#')}";
        var accessors = evt.GetAccessors();
        return WithAccessors(new Member(type, name, docId, "unknown", Attributes(evt.GetCustomAttributes()), Documentation(docId))
        {
            ReturnType = exact.Type(reader, evt.Type), MetadataFlags = (int)evt.Attributes,
        }, ("add", accessors.Adder), ("remove", accessors.Remover), ("raise", accessors.Raiser));
    }

    private Member WithAccessors(Member member, params (string Kind, MethodDefinitionHandle Handle)[] handles)
    {
        var methods = handles.Where(h => !h.Handle.IsNil).ToDictionary(h => h.Kind, h => Method(h.Handle, member.DeclaringType));
        var strongest = methods.Values.OrderBy(m => Array.IndexOf(AccessOrder, m.Accessibility)).LastOrDefault();
        return member with
        {
            Accessors = methods,
            Accessibility = strongest?.Accessibility ?? "unknown",
            IsStatic = strongest?.IsStatic ?? false,
            IsVirtual = strongest?.IsVirtual ?? false,
            IsOverride = strongest?.IsOverride ?? false,
            Parameters = member.Parameters?.Select((p, i) => strongest?.Parameters?[i] ?? p).ToArray(),
        };
    }

    private object Parameter(string type, Parameter? parameter)
    {
        var flags = parameter?.Attributes ?? 0;
        var byRef = type.EndsWith('&') || type.Contains("& mod", StringComparison.Ordinal);
        var isOut = flags.HasFlag(ParameterAttributes.Out);
        var isIn = flags.HasFlag(ParameterAttributes.In);
        return new
        {
            Name = parameter is { } p ? reader.GetString(p.Name) : "", Type = type,
            Out = byRef && isOut, In = byRef && isIn, Ref = byRef && !isOut && !isIn,
            Optional = flags.HasFlag(ParameterAttributes.Optional),
            Default = parameter is { } value ? Constant(value.GetDefaultValue()) : null,
            MetadataFlags = (int)flags,
            Attributes = parameter is { } attr ? Attributes(attr.GetCustomAttributes()) : null,
        };
    }

    private object[] Generics(GenericParameterHandleCollection parameters) => parameters.Select(handle =>
    {
        var parameter = reader.GetGenericParameter(handle);
        return (object)new
        {
            Name = reader.GetString(parameter.Name), Position = parameter.Index,
            Flags = parameter.Attributes.ToString(), MetadataFlags = (int)parameter.Attributes,
            Constraints = parameter.GetConstraints().Select(h => exact.Type(reader, reader.GetGenericParameterConstraint(h).Type)),
            Attributes = Attributes(parameter.GetCustomAttributes()),
        };
    }).ToArray();

    private string? Constant(ConstantHandle handle)
    {
        if (handle.IsNil) return null;
        var constant = reader.GetConstant(handle);
        var value = reader.GetBlobReader(constant.Value).ReadConstant(constant.TypeCode);
        return JsonSerializer.Serialize(value, new JsonSerializerOptions
        {
            NumberHandling = System.Text.Json.Serialization.JsonNumberHandling.AllowNamedFloatingPointLiterals,
        });
    }

    private object? Documentation(string id)
    {
        if (!docs.TryGetValue(id, out var node)) return null;
        string? Text(string name) => node.Element(name)?.Value.Trim();
        return new
        {
            Summary = Text("summary"), Remarks = Text("remarks"), Return = Text("returns"),
            Params = node.Elements("param").Where(e => e.Attribute("name") != null).GroupBy(e => (string)e.Attribute("name")!)
                .ToDictionary(g => g.Key, g => g.First().Value.Trim()),
            Examples = node.Elements("example").Select(e => e.Value.Trim()),
            Xml = node.ToString(SaveOptions.DisableFormatting),
        };
    }

    private ApiAttribute[] Attributes(CustomAttributeHandleCollection handles) => handles.Select(handle =>
    {
        var attribute = reader.GetCustomAttribute(handle);
        var owner = attribute.Constructor.Kind == HandleKind.MethodDefinition
            ? (EntityHandle)reader.GetMethodDefinition((MethodDefinitionHandle)attribute.Constructor).GetDeclaringType()
            : reader.GetMemberReference((MemberReferenceHandle)attribute.Constructor).Parent;
        var name = exact.Type(reader, owner);
        var blob = Convert.ToHexString(reader.GetBlobBytes(attribute.Value));
        try
        {
            var decoded = attribute.DecodeValue(exact);
            return new ApiAttribute(name, blob, decoded.FixedArguments.Select(a => AttributeValue(a.Value)).ToArray(),
                decoded.NamedArguments.Select(a => (object)new { a.Name, Kind = a.Kind.ToString(), a.Type, Value = AttributeValue(a.Value) }).ToArray());
        }
        catch (BadImageFormatException) { return new ApiAttribute(name, blob); }
    }).ToArray();

    private static object? AttributeValue(object? value) => value switch
    {
        ImmutableArray<CustomAttributeTypedArgument<string>> values => values.Select(a => AttributeValue(a.Value)).ToArray(),
        double number when !double.IsFinite(number) => number.ToString(System.Globalization.CultureInfo.InvariantCulture),
        float number when !float.IsFinite(number) => number.ToString(System.Globalization.CultureInfo.InvariantCulture),
        _ => value,
    };

    private static string Arguments(ImmutableArray<string> parameters) => parameters.IsEmpty ? "" : $"({string.Join(",", parameters)})";
    private static readonly string[] AccessOrder = ["unknown", "private", "private protected", "internal", "protected", "protected internal", "public"];
    private static string MemberAccess(int flags) => AccessOrder[(flags & 7) < 7 ? flags & 7 : 0];
    private static string TypeAccess(TypeAttributes flags) => (flags & TypeAttributes.VisibilityMask) switch
    {
        TypeAttributes.Public or TypeAttributes.NestedPublic => "public",
        TypeAttributes.NestedPrivate => "private",
        TypeAttributes.NestedFamily => "protected",
        TypeAttributes.NestedFamANDAssem => "private protected",
        TypeAttributes.NestedFamORAssem => "protected internal",
        _ => "internal",
    };

    private static bool ExternallyVisible(string access) => access is "public" or "protected" or "protected internal";
    private static bool IsObsolete(ApiAttribute[] attributes) => attributes.Any(a => a.FullName == "System.ObsoleteAttribute");

    private record ApiAttribute(string FullName, string Blob, object?[]? ConstructorArguments = null, object[]? NamedArguments = null);

    private record Member(string DeclaringType, string Name, string DocId, string Accessibility, ApiAttribute[] Attributes, object? Documentation)
    {
        public string FullName => $"{DeclaringType}.{Name}";
        public bool IsPublic => Accessibility == "public";
        public bool IsProtected => Accessibility is "protected" or "protected internal";
        public bool Obsolete => IsObsolete(Attributes);
        public bool IsExtension => Attributes.Any(a => a.FullName == "System.Runtime.CompilerServices.ExtensionAttribute");
        public bool IsStatic { get; init; }
        public bool IsVirtual { get; init; }
        public bool IsOverride { get; init; }
        public int MetadataFlags { get; init; }
        public byte? CallingConvention { get; init; }
        public int? RequiredParameterCount { get; init; }
        public string? ReturnType { get; init; }
        public string? FieldType { get; init; }
        public string? Constant { get; init; }
        public object[]? Parameters { get; init; }
        public object[]? GenericParameters { get; init; }
        public ApiAttribute[]? ReturnAttributes { get; init; }
        public Dictionary<string, Member>? Accessors { get; init; }
    }
}
