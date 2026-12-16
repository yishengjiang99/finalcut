import SwiftUI

/// Saved looks: one tap applies the look to the selected clip as one undo.
struct EditRecipesSheet: View {
    @ObservedObject var model: EditorViewModel
    @Environment(\.dismiss) private var dismiss
    @State private var renaming: EditRecipe?
    @State private var renameText = ""
    @State private var status: String?

    var body: some View {
        NavigationStack {
            Group {
                if model.editRecipes.recipes.isEmpty {
                    empty
                } else {
                    list
                }
            }
            .background(AppTheme.background)
            .navigationTitle("Looks")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .accessibilityIdentifier("LooksDone")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .accessibilityIdentifier("EditRecipesSheet")
        .alert("Rename look", isPresented: Binding(
            get: { renaming != nil },
            set: { if !$0 { renaming = nil } }
        )) {
            TextField("Name", text: $renameText)
            Button("Save") { commitRename() }
            Button("Cancel", role: .cancel) { renaming = nil }
        } message: {
            Text("This only changes the name. The look stays the same.")
        }
        .onAppear { model.loadEditRecipes() }
    }

    private var empty: some View {
        VStack(spacing: 10) {
            Image(systemName: "slider.horizontal.3")
                .font(.title2)
                .foregroundStyle(AppTheme.accent)
            Text("No saved looks yet")
                .font(.headline)
                .foregroundStyle(AppTheme.textPrimary)
            Text("After an edit, say “save this as my vlog look” in chat. Then apply it here, or say “apply my vlog look”.")
                .font(.subheadline)
                .foregroundStyle(AppTheme.textSecondary)
                .multilineTextAlignment(.center)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var list: some View {
        List {
            if let status {
                Text(status)
                    .font(.caption)
                    .foregroundStyle(AppTheme.textSecondary)
                    .listRowBackground(AppTheme.surface)
            }
            ForEach(model.editRecipes.sortedByRecent()) { recipe in
                VStack(alignment: .leading, spacing: 8) {
                    Button {
                        apply(recipe)
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(recipe.name)
                                .font(.body.weight(.semibold))
                                .foregroundStyle(AppTheme.textPrimary)
                            Text(detail(recipe))
                                .font(.caption)
                                .foregroundStyle(AppTheme.textSecondary)
                                .lineLimit(1)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(model.isBusy || model.localVideoURL == nil)
                    .accessibilityIdentifier("RecipeApply")
                    .accessibilityLabel("Apply \(recipe.name)")
                    HStack(spacing: 16) {
                        Button("Rename") { beginRename(recipe) }
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(AppTheme.accent)
                            .accessibilityIdentifier("RecipeRename")
                        Button("Delete") { model.deleteSavedRecipe(id: recipe.id) }
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(AppTheme.danger)
                            .accessibilityIdentifier("RecipeDelete")
                    }
                }
                .listRowBackground(AppTheme.surface)
                .swipeActions(edge: .trailing) {
                    Button("Delete", role: .destructive) { model.deleteSavedRecipe(id: recipe.id) }
                }
            }
        }
        .scrollContentBackground(.hidden)
    }

    private func detail(_ recipe: EditRecipe) -> String {
        let tools = recipe.steps.map(\.tool).prefix(3).joined(separator: ", ")
        let count = recipe.steps.count == 1 ? "1 step" : "\(recipe.steps.count) steps"
        return "\(count) · \(tools)"
    }

    private func apply(_ recipe: EditRecipe) {
        status = "Applying \(recipe.name)…"
        Task {
            let message = await model.applySavedRecipe(recipe)
            status = message
        }
    }

    private func beginRename(_ recipe: EditRecipe) {
        renameText = recipe.name
        renaming = recipe
    }

    private func commitRename() {
        guard let recipe = renaming else { return }
        if let error = model.renameSavedRecipe(id: recipe.id, to: renameText) {
            status = error
        } else {
            status = "Renamed to \(renameText)."
        }
        renaming = nil
    }
}
