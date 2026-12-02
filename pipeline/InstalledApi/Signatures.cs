using System.Collections.Immutable;
using System.Reflection.Metadata;

// ECMA-335 metadata names are retained for definitions and XML documentation IDs.
// The exact form retains modifiers, array shape, and function-pointer signatures.
internal sealed class Signatures(bool exact, IReadOnlyDictionary<string, PrimitiveTypeCode>? enumTypes = null)
    : ISignatureTypeProvider<string, object?>, ICustomAttributeTypeProvider<string>
{
    public string Type(MetadataReader reader, EntityHandle handle) => handle.IsNil ? "" : handle.Kind switch
    {
        HandleKind.TypeDefinition => GetTypeFromDefinition(reader, (TypeDefinitionHandle)handle, 0),
        HandleKind.TypeReference => GetTypeFromReference(reader, (TypeReferenceHandle)handle, 0),
        HandleKind.TypeSpecification => GetTypeFromSpecification(reader, null, (TypeSpecificationHandle)handle, 0),
        _ => throw new BadImageFormatException($"Unexpected type handle {handle.Kind}"),
    };

    public string GetTypeFromDefinition(MetadataReader reader, TypeDefinitionHandle handle, byte kind)
    {
        var type = reader.GetTypeDefinition(handle);
        return type.IsNested
            ? GetTypeFromDefinition(reader, type.GetDeclaringType(), kind) + "." + reader.GetString(type.Name)
            : Qualify(reader.GetString(type.Namespace), reader.GetString(type.Name));
    }

    public string GetTypeFromReference(MetadataReader reader, TypeReferenceHandle handle, byte kind)
    {
        var type = reader.GetTypeReference(handle);
        return type.ResolutionScope.Kind == HandleKind.TypeReference
            ? GetTypeFromReference(reader, (TypeReferenceHandle)type.ResolutionScope, kind) + "." + reader.GetString(type.Name)
            : Qualify(reader.GetString(type.Namespace), reader.GetString(type.Name));
    }

    private static string Qualify(string ns, string name) => ns.Length == 0 ? name : $"{ns}.{name}";

    public string GetTypeFromSpecification(MetadataReader reader, object? context, TypeSpecificationHandle handle, byte kind) =>
        reader.GetTypeSpecification(handle).DecodeSignature(this, context);

    public string GetPrimitiveType(PrimitiveTypeCode code) => "System." + code;
    public string GetGenericTypeParameter(object? context, int index) => $"`{index}";
    public string GetGenericMethodParameter(object? context, int index) => $"``{index}";
    public string GetPointerType(string element) => element + "*";
    public string GetSZArrayType(string element) => element + "[]";
    public string GetByReferenceType(string element) => element + (exact ? "&" : "@");
    public string GetPinnedType(string element) => exact ? element + " pinned" : element;
    public string GetModifiedType(string modifier, string element, bool required) =>
        exact ? $"{element} {(required ? "modreq" : "modopt")}({modifier})" : element;

    public string GetArrayType(string element, ArrayShape shape)
    {
        var bounds = Enumerable.Range(0, shape.Rank).Select(i =>
        {
            var lower = i < shape.LowerBounds.Length ? shape.LowerBounds[i] : 0;
            return $"{lower}:{(i < shape.Sizes.Length ? shape.Sizes[i].ToString() : "")}";
        });
        return $"{element}[{string.Join(",", bounds)}]";
    }

    public string GetFunctionPointerType(MethodSignature<string> signature) => exact
        ? $"fnptr[{signature.Header.RawValue:X2};required={signature.RequiredParameterCount}]({string.Join(",", signature.ParameterTypes)})->{signature.ReturnType}"
        : "";

    public string GetGenericInstantiation(string definition, ImmutableArray<string> arguments)
    {
        var offset = 0;
        return System.Text.RegularExpressions.Regex.Replace(definition, @"`(\d+)", match =>
        {
            var count = int.Parse(match.Groups[1].Value);
            var part = string.Join(",", arguments.Skip(offset).Take(count));
            offset += count;
            return (exact ? "<" : "{") + part + (exact ? ">" : "}");
        });
    }

    public string GetSystemType() => "System.Type";
    public bool IsSystemType(string type) => type == GetSystemType();
    public string GetTypeFromSerializedName(string name) => name;
    public PrimitiveTypeCode GetUnderlyingEnumType(string type)
    {
        var shortName = type.Split(',')[0].Trim().Replace('+', '.');
        if (enumTypes?.TryGetValue(shortName, out var code) == true) return code;
        throw new BadImageFormatException($"Underlying type for {shortName} is unavailable");
    }
}
