using System.Buffers.Binary;
using System.Reflection.Emit;
using System.Reflection.Metadata;
using System.Reflection.Metadata.Ecma335;
using System.Reflection.PortableExecutable;
using System.Text.RegularExpressions;

internal static class CompilerEvidence
{
    private static readonly Dictionary<ushort, OperandType> Operands = typeof(OpCodes).GetFields()
        .Where(field => field.FieldType == typeof(OpCode))
        .Select(field => (OpCode)field.GetValue(null)!)
        .GroupBy(op => unchecked((ushort)op.Value)).ToDictionary(group => group.Key, group => group.First().OperandType);

    // Recognize the Facepunch Rules.BaseAccess shape. Capture evidence about
    // assembly-wide entries only. Roslyn still decides whether a usage passes.
    internal static string[]? Read(MetadataReader reader, PEReader pe)
    {
        if (reader.GetString(reader.GetAssemblyDefinition().Name) != "Sandbox.Compiling") return null;
        var definitions = reader.TypeDefinitions.Select(reader.GetTypeDefinition).ToArray();
        var checks = definitions.Any(t => reader.GetString(t.Name) == "AccessRules" &&
            t.GetMethods().Any(h => reader.GetString(reader.GetMethodDefinition(h).Name) == "WholesaleAssembly"));
        if (!checks) return null;
        foreach (var rules in definitions.Where(t => reader.GetString(t.Namespace) == "Sandbox" && reader.GetString(t.Name) == "Rules"))
        {
            var field = rules.GetFields().FirstOrDefault(h => reader.GetString(reader.GetFieldDefinition(h).Name) == "BaseAccess");
            var initializer = rules.GetMethods().Select(reader.GetMethodDefinition).FirstOrDefault(m => reader.GetString(m.Name) == ".cctor");
            if (field.IsNil || initializer.RelativeVirtualAddress == 0) return null;
            try
            {
                // The initializer stores each array into its own static field.
                var strings = new List<string>();
                foreach (var (opcode, token) in Instructions(pe.GetMethodBody(initializer.RelativeVirtualAddress).GetILBytes()!))
                {
                    if (opcode == unchecked((ushort)OpCodes.Ldstr.Value)) strings.Add(reader.GetUserString(MetadataTokens.UserStringHandle(token & 0xffffff)));
                    if (opcode != unchecked((ushort)OpCodes.Stsfld.Value)) continue;
                    if (token == MetadataTokens.GetToken(field)) return strings
                        .Where(value => Regex.IsMatch(value, @"^Sandbox\.[\w.]+/\*$"))
                        .Select(value => value[..^2]).Distinct().Order().ToArray();
                    strings.Clear();
                }
            }
            catch (BadImageFormatException) { return null; }
        }
        return null;
    }

    private static IEnumerable<(ushort Opcode, int Token)> Instructions(byte[] il)
    {
        var offset = 0;
        while (offset < il.Length)
        {
            ushort opcode = il[offset++];
            if (opcode == 0xfe && offset < il.Length) opcode = (ushort)(0xfe00 | il[offset++]);
            if (!Operands.TryGetValue(opcode, out var operand)) throw new BadImageFormatException();
            var size = operand switch
            {
                OperandType.InlineNone => 0,
                OperandType.ShortInlineBrTarget or OperandType.ShortInlineI or OperandType.ShortInlineVar => 1,
                OperandType.InlineVar => 2,
                OperandType.InlineI8 or OperandType.InlineR => 8,
                OperandType.InlineSwitch => SwitchSize(il, offset),
                _ => 4,
            };
            if (size > il.Length - offset) throw new BadImageFormatException();
            var token = size == 4 ? BinaryPrimitives.ReadInt32LittleEndian(il.AsSpan(offset, 4)) : 0;
            offset += size;
            yield return (opcode, token);
        }
    }

    private static int SwitchSize(byte[] il, int offset)
    {
        if (il.Length - offset < 4) throw new BadImageFormatException();
        var length = BinaryPrimitives.ReadUInt32LittleEndian(il.AsSpan(offset, 4));
        if (length > (il.Length - offset - 4) / 4) throw new BadImageFormatException();
        return 4 + (int)length * 4;
    }
}
