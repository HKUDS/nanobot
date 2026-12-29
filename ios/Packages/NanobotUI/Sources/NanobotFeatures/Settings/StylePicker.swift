import NanobotDesign
import SwiftUI

/// The style presets as swatches, each a still of its own scene.
struct StylePicker: View {
    @Binding var selection: ThemePreset

    var body: some View {
        HStack(spacing: 12) {
            ForEach(ThemePreset.allCases) { preset in
                let chosen = selection == preset
                Button {
                    selection = preset
                } label: {
                    VStack(spacing: 8) {
                        SceneBackdrop(still: true)
                            .environment(\.theme, preset.theme)
                            .frame(height: 92)
                            .clipShape(.rect(cornerRadius: 14, style: .continuous))
                            .overlay {
                                RoundedRectangle(cornerRadius: 14, style: .continuous)
                                    .strokeBorder(chosen ? Palette.ink : Palette.hairline, lineWidth: chosen ? 2 : 1)
                            }
                        Text(preset.title)
                            .font(.subheadline.weight(chosen ? .semibold : .regular))
                            .foregroundStyle(chosen ? Palette.ink : Palette.muted)
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(preset.title)
                .accessibilityAddTraits(chosen ? .isSelected : [])
            }
        }
        .padding(.vertical, 6)
        .animation(.snappy, value: selection)
        .sensoryFeedback(.selection, trigger: selection)
    }
}
